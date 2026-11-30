import SwiftUI

/*
 * The tasks your agent gave from a chat, as one compact card under the answer that gave them (DESIGN.md "The tasks it
 * gave, as one card", Core/TasksGiven.swift; the owner's mockups as inspiration, 29 November 2026: "delegation reads as
 * one compact card"): its head an eyebrow ("Gave 2 tasks · all done"), each task a row of the same height (its agent's
 * still face, its name, what it did in a line, how long it took or how it stands), a row that opens its thread; a task the
 * team doesn't hold yet a row in waiting of that height, so nothing moves as they come. Under them, folded, the run's
 * timeline (RunTimelineView), drawn once opened. Nothing in it moves at rest.
 */
struct GivenCard: View {
    let session: Session
    let ids: [String]
    /// The run's timeline, open: kept open as the card is drawn again.
    @State private var timelineOpen = false
    @Environment(\.openPlace) private var openPlace
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
            Divider()
            fold(team: team, faces: faces)
        }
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

    /// Run timeline and the run's length, folded; the timeline drawn once opened, as the team stands as it is drawn.
    @ViewBuilder private func fold(team: TeamSnapshot?, faces: [TasksGiven.Face]) -> some View {
        let timeline = RunTimeline.of(ids, tasks: team?.tasks ?? [], agents: faces, now: Date.now.timeIntervalSince1970 * 1000)
        Button {
            withAnimation(reduceMotion ? nil : .snappy) { timelineOpen.toggle() }
        } label: {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.line)) : AnyLayout(HStackLayout(spacing: Space.s2))
            layout {
                HStack(spacing: Space.s2) {
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).rotationEffect(.degrees(timelineOpen ? 90 : 0)).accessibilityHidden(true)
                    Text("Run timeline")
                }
                if !typeSize.isAccessibilitySize { Spacer(minLength: Space.s2) }
                Text(timeline.span).monospacedDigit()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .frame(minHeight: Metrics.touch)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Run timeline, \(timeline.span)")
        .accessibilityValue(timelineOpen ? "Shown" : "Folded")
        .accessibilityIdentifier("given.timeline")
        if timelineOpen {
            RunTimelineView(timeline: timeline, headed: false).padding(.bottom, Space.s3)
        }
    }
}

/// A run's timeline (DESIGN.md "The run timeline", Core/RunTimeline.swift): a bar for each agent over the run's own time,
/// in that agent's colour (red where its work didn't pass; an outline mark where it was given while it waits), with its
/// length; marks along the top (the first and the last where there is no room for five); then the run's events, each with
/// its time on the clock in mono. Still: work in hand is drawn to the moment it was drawn.
struct RunTimelineView: View {
    let timeline: RunTimeline
    /// Its own head (RUN TIMELINE and its length); false under the given card, whose fold says them.
    var headed = true
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Its columns beside the track: who, and how long.
    private var whoWidth: CGFloat { typeSize.isAccessibilitySize ? 0 : 88 }
    private let lengthWidth: CGFloat = 64

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s3) {
            if headed {
                HStack {
                    Eyebrow("Run timeline")
                    Spacer(minLength: Space.s2)
                    Text(timeline.span).font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            chart
            if !timeline.events.isEmpty { events }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("run.timeline")
    }

    private var chart: some View {
        VStack(alignment: .leading, spacing: Space.s1) {
            row(who: { EmptyView() }, length: "") { width in
                // Five marks at the quarters; the first and the last alone below 440 points of its own width.
                let few = width + whoWidth + lengthWidth < 440
                ZStack(alignment: .topLeading) {
                    ForEach(timeline.ticks.indices, id: \.self) { i in
                        if !few || i == 0 || i == timeline.ticks.count - 1 {
                            let tick = timeline.ticks[i]
                            Text(tick.label)
                                .font(.caption2)
                                .monospacedDigit()
                                .foregroundStyle(.tertiary)
                                .fixedSize()
                                .frame(width: 60, alignment: i == 0 ? .leading : i == timeline.ticks.count - 1 ? .trailing : .center)
                                .offset(x: tick.x * width - (i == 0 ? 0 : i == timeline.ticks.count - 1 ? 60 : 30))
                        }
                    }
                }
            }
            .frame(height: 16)
            ForEach(timeline.bars) { bar in
                row(who: {
                    HStack(spacing: Space.s1) {
                        AgentFace(id: bar.assignee, profile: bar.avatar, size: 16, dot: false)
                        Text(bar.name).font(.caption).lineLimit(1)
                    }
                }, length: bar.label) { width in
                    track(bar, width: width)
                }
                .frame(minHeight: 24)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(timeline.bars.count) \(timeline.bars.count == 1 ? "agent" : "agents") over \(timeline.span): \(timeline.bars.map { "\($0.name), \($0.label)" }.joined(separator: "; "))")
    }

    /// One row: who, the track, and how long; at the accessibility sizes who is over its track.
    private func row(@ViewBuilder who: () -> some View, length: String, @ViewBuilder track: @escaping (CGFloat) -> some View) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.line)) : AnyLayout(HStackLayout(spacing: Space.s2))
        return layout {
            who().frame(width: typeSize.isAccessibilitySize ? nil : whoWidth, alignment: .leading)
            HStack(spacing: Space.s2) {
                GeometryReader { proxy in track(proxy.size.width) }
                    .frame(height: 16)
                Text(length).font(.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(1).frame(width: lengthWidth, alignment: .trailing)
            }
        }
    }

    /// Its track, ruled at each quarter, and its bar: from where its run began to where it ended (or a mark where it was
    /// given, while it waits), in its agent's colour, red where its work didn't pass.
    private func track(_ bar: RunTimeline.Bar, width: CGFloat) -> some View {
        let colour = bar.tone == .failed ? Color.danger : Color(hex: AgentMark.palette[AgentGlass.of(id: bar.assignee, profile: bar.avatar).color].forms.on(scheme == .dark ? .dark : .light))
        return ZStack(alignment: .leading) {
            ForEach(timeline.ticks.indices, id: \.self) { i in
                Rectangle().fill(Color.hairline).frame(width: 1, height: 16).offset(x: min(width - 1, timeline.ticks[i].x * width))
            }
            if bar.tone == .waiting {
                Circle().strokeBorder(colour, lineWidth: 1.5).frame(width: 9, height: 9).offset(x: min(width - 9, bar.x0 * width))
            } else {
                Capsule().fill(colour).frame(width: max(6, (bar.x1 - bar.x0) * width), height: 8).offset(x: min(width - 6, bar.x0 * width))
            }
        }
        .frame(width: width, height: 16, alignment: .leading)
    }

    private var events: some View {
        VStack(alignment: .leading, spacing: Space.s1) {
            ForEach(Array(timeline.events.enumerated()), id: \.offset) { _, event in
                // (A time is never broken: at the accessibility sizes it is a line of its own over what happened.)
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.s2))
                layout {
                    Text(event.time).font(.caption.monospaced()).foregroundStyle(.secondary).fixedSize()
                    Text("\(Text(event.who).fontWeight(.semibold)) \(event.text)")
                        .font(.caption)
                        .foregroundStyle(event.tone == .failed ? AnyShapeStyle(Color.danger) : AnyShapeStyle(.primary))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("What happened")
    }
}
