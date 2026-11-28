#if os(iOS)
import SwiftUI

/// What needs you in a chat, as its last message (the owner's word of 28 November 2026, Grok Bot's asks answered in
/// place; the lead's of the same day: no Needs you screen, each ask in its own chat): its first decision with its one
/// answer, and how many more wait there, every ask at once a tap away (the sheet your agent's ••• opens too). Nothing
/// while nothing does. In an agent's chat, that agent's own approvals (its proposals are
/// answered on its tasks' rows there); in your agent's, everything that is no agent's: a device asking to join, a key it
/// asked for, a question, an approval no agent stands for. An approval a link or a notification opens (`approval/<id>`)
/// is opened here, in its chat, its yes behind Face ID.
struct NeedsCard: View {
    let session: Session
    /// The agent whose chat it is; nil: your agent's.
    var agent: String? = nil
    @State private var desk = DecisionDesk()
    @State private var open: ActionView?
    /// Every ask at once (the rest of this chat's, and every other chat's), from "N more".
    @State private var all = false
    @Environment(\.openPlace) private var openPlace

    var body: some View {
        Group {
            if let work = session.attended {
                let decisions = Self.mine(desk.decisions(session, work, go: { openPlace?($0) }), agent: agent)
                if let first = decisions.first {
                    // Its first ask, answered in place, and how many more wait here, every ask at once a tap away: the
                    // flow carries one ask, not a pile of them (PerfTests.testScrollChat: every ask in the flow cost a
                    // scroll's accessibility snapshots 58 ms a second, against 0 with one).
                    VStack(alignment: .leading, spacing: 0) {
                        DecisionRow(decision: first, busy: desk.busy.contains(first.id))
                        if decisions.count > 1 {
                            Divider()
                            Button { all = true } label: {
                                HStack {
                                    Text("\(decisions.count - 1) more need you").font(.subheadline.weight(.semibold))
                                    Spacer(minLength: Space.s2)
                                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .frame(minHeight: Metrics.touch)
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("chat.needs.more")
                        }
                    }
                    .padding(.horizontal, Space.s4)
                    .padding(.vertical, Space.s1)
                    // A message of its own in the chat's flow: the quiet ground its answers have.
                    .background(.fill.tertiary, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
                    .modifier(DecisionDeskSheets(desk: desk, session: session))
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("chat.needs")
                }
            }
        }
        .sheet(item: $open) { action in ApprovalSheet(session: session, action: action, guarded: true) }
        // Each ask's service by its connector's own name, read once where one is named (Session.knowConnectors).
        .task(id: session.waiting.map(\.connector)) { await session.knowConnectors(session.waiting.map(\.connector)) }
        .sheet(isPresented: $all) {
            NavigationStack {
                InboxView(session: session)
                    .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Done") { all = false } } }
            }
        }
        // An approval its link or its notification's Approve asked to see, when it is this chat's: its card, its yes
        // behind Face ID.
        .task(id: session.approvalToOpen) {
            guard let id = session.approvalToOpen else { return }
            if !session.waiting.contains(where: { $0.id == id }) { await session.reread(["actions"], force: true) }
            guard let action = session.waiting.first(where: { $0.id == id }), Self.chat(of: action, work: session.attended) == agent else { return }
            session.approvalToOpen = nil
            open = action
        }
    }

    /// The decisions that wait in this chat: an agent's approvals in its own; everything that is no agent's in your
    /// agent's.
    static func mine(_ decisions: [Decision], agent: String?) -> [Decision] {
        decisions.filter { decision in
            switch decision.lead {
            case .agent(let id, _): agent == id && decision.id.hasPrefix("action:")
            case .symbol: agent == nil
            }
        }
    }

    /// The chat an approval waits in, as `mine` places it (DecisionDesk.decisions): its agent's while the team's work says
    /// that agent waits on your Allow, else your agent's (nil).
    static func chat(of action: ActionView, work: Attended?) -> String? {
        guard let agent = Roster.agentOfCaller(action.by), let work, work.needs.contains(where: { $0.word == "Allow?" && $0.agent.id == agent }) else { return nil }
        return agent
    }

    /// Where what needs you opens when it is no one ask (a notification of what needs you, Read, "N more in Needs you"), on
    /// an iPhone and an iPad alike: your agent's chat, whose ••• lists every ask at once. There is no Needs you screen
    /// (the lead's word, 28 November 2026).
    static var place: Place { .primary }

    /// Where an approval's link (or its notification) opens it, on an iPhone and an iPad alike: the chat it waits in
    /// (`chat`), else `place`; the actions read again first when this one isn't known yet.
    static func place(of id: String, in session: Session) async -> Place {
        if !session.waiting.contains(where: { $0.id == id }) { await session.reread(["actions"], force: true) }
        let agent = session.waiting.first { $0.id == id }.flatMap { chat(of: $0, work: session.attended) }
        return agent.map { .agent($0) } ?? Self.place
    }
}
#endif
