import SwiftUI

/*
 * The tasks your agent gave from a chat, as one compact card under the answer that gave them (DESIGN.md "The tasks it
 * gave, as one card", Core/TasksGiven.swift; the owner's mockups as inspiration, 29 November 2026: "delegation reads as
 * one compact card"): its head an eyebrow ("Gave 2 tasks · all done"), each task a row of the same height (its agent's
 * still face, its name, what it did in a line, how long it took or how it stands), a row that opens its thread; a task the
 * team doesn't hold yet a row in waiting of that height, so nothing moves as they come. Nothing in it moves at rest.
 */
struct GivenCard: View {
    let session: Session
    let ids: [String]
    @Environment(\.openPlace) private var openPlace
    @Environment(\.dynamicTypeSize) private var typeSize

    /// A row's height, the same for every row, in waiting or not (no layout shift as the team's tasks come).
    static let rowHeight: CGFloat = 56

    var body: some View {
        let team = session.team
        let faces = (team?.agents ?? []).map(TasksGiven.Face.init)
        let known = team.map { TasksGiven.rows(ids, tasks: $0.tasks, agents: faces, removed: $0.removed ?? []) } ?? []
        let rows: [TasksGiven.Row?] = ids.map { id in known.first { $0.id == id } }
        let head = TasksGiven.head(rows.map { $0?.tone ?? .waiting })
        VStack(alignment: .leading, spacing: 0) {
            Eyebrow(head)
                .padding(.top, Space.s3)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("given.head")
            ForEach(Array(ids.enumerated()), id: \.offset) { index, id in
                if index > 0 { Divider().padding(.leading, 24 + Space.s3) }
                if let row = rows[index] { line(row) } else { waiting(id) }
            }
        }
        .padding(.bottom, Space.s1)
        .padding(.horizontal, Space.s4)
        // A message of its own in the chat's flow: the quiet ground its answers have.
        .background(.fill.tertiary, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(head)
        .accessibilityIdentifier("chat.given")
    }

    /// A task it gave: its agent's face, still; its name and what it did in a line (its verdict first, in red, where it
    /// didn't pass); and how long its run took, or how it stands, with where its work went once shipped.
    private func line(_ row: TasksGiven.Row) -> some View {
        let end = [row.shipped, row.end.isEmpty ? nil : row.end].compactMap(\.self).joined(separator: " · ")
        let words = Text("\(row.verdict.map { Text("\($0) · ").foregroundStyle(Color.danger) } ?? Text(""))\(row.line)")
        return Button { openPlace?(.task(row.id)) } label: {
            Group {
                if typeSize.isAccessibilitySize {
                    // At the accessibility sizes nothing is cut: its name beside its face, then its line and its length.
                    VStack(alignment: .leading, spacing: Space.s1) {
                        HStack(spacing: Space.s2) {
                            AgentFace(id: row.assignee, profile: row.avatar, size: 24, dot: false)
                            Text(row.name).font(.footnote.weight(.semibold)).foregroundStyle(.primary)
                        }
                        words.font(.footnote).foregroundStyle(.secondary).lineLimit(3)
                        if !end.isEmpty { Text(end).font(.caption).monospacedDigit().foregroundStyle(.secondary) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, Space.s2)
                } else {
                    HStack(spacing: Space.s3) {
                        AgentFace(id: row.assignee, profile: row.avatar, size: 24, dot: false)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(row.name).font(.footnote.weight(.semibold)).foregroundStyle(.primary)
                            words.font(.footnote).foregroundStyle(.secondary)
                        }
                        .lineLimit(1)
                        Spacer(minLength: Space.s2)
                        if !end.isEmpty {
                            Text(end).font(.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).layoutPriority(1)
                        }
                    }
                }
            }
            .frame(minHeight: Self.rowHeight)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(openPlace == nil)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(row.name): \(row.verdict.map { "\($0). " } ?? "")\(row.line)\(end.isEmpty ? "" : ". \(end)")")
        .accessibilityHint("Opens its thread")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("given.\(row.id)")
    }

    /// A task the team doesn't hold yet (or before the team is read): a row in waiting, the height of any other.
    private func waiting(_ id: String) -> some View {
        HStack(spacing: Space.s3) {
            Circle().fill(.quaternary).frame(width: 24, height: 24)
            RoundedRectangle(cornerRadius: 4, style: .continuous).fill(.quaternary).frame(width: 140, height: 10)
            Spacer(minLength: 0)
        }
        .frame(minHeight: Self.rowHeight)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("A task it gave, being read")
    }
}
