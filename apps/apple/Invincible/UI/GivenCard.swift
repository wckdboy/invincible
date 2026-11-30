import SwiftUI

/*
 * The tasks your agent gave from a chat, as one compact card under the answer that gave them (DESIGN.md "The tasks it
 * gave, as one card", Core/TasksGiven.swift; the owner's mockups as inspiration, 29 November 2026: "delegation reads as
 * one compact card"): its head an eyebrow ("Gave 2 tasks · all done"), each task a row of the same height (its agent's
 * still face, its name, what it did in a line, how long it took or how it stands), a row that opens its thread, with a ⋯
 * beside it to stop a task in hand (the strip at the chat's foot doesn't repeat what a card shows: UnderwayBar); a task the
 * team doesn't hold yet a row in waiting of that height, so nothing moves as they come. Under them, folded, the run's
 * timeline (RunTimelineView), drawn once opened. Nothing in it moves at rest.
 */
struct GivenCard: View {
    let session: Session
    let ids: [String]
    /// The run's timeline, open: kept open as the card is drawn again.
    @State private var timelineOpen = false
    /// A task being stopped from its row, and why one wasn't.
    @State private var stopping: String?
    @State private var trouble: String?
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
            ForEach(ids.indices, id: \.self) { index in
                if index > 0 { Divider().padding(.leading, 24 + Space.s3) }
                if let row = rows[index] {
                    HStack(spacing: 0) {
                        line(row)
                        if canStop(row.id, in: team) { more(row) }
                    }
                } else {
                    waiting
                }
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
        .alert("That didn't go through", isPresented: .init(get: { trouble != nil }, set: { if !$0 { trouble = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(trouble ?? "")
        }
    }

    /// A task it gave: its row, which opens its thread.
    private func line(_ row: TasksGiven.Row) -> some View {
        let end = row.ends
        return Button { openPlace?(.task(row.id)) } label: { GivenRow(row: row).contentShape(.rect) }
            .buttonStyle(.plain)
            .disabled(openPlace == nil)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(row.name): \(row.verdict.map { "\($0). " } ?? "")\(row.line)\(end.isEmpty ? "" : ". \(end)")")
            .accessibilityHint("Opens its thread")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("given.\(row.id)")
    }

    /// A task in hand (queued or at work), where this device may stop it, as its thread offers it.
    private func canStop(_ id: String, in team: TeamSnapshot?) -> Bool {
        session.can("fleet:admin") && team?.tasks.first { $0.id == id }.map { TaskCard.actions($0).contains(.stop) } == true
    }

    /// A row's ⋯: Stop, which the strip at the chat's foot offered before the card showed the task (the web's givenMore).
    private func more(_ row: TasksGiven.Row) -> some View {
        Menu {
            Button { stop(row.id) } label: { Label(TaskAnswers.title(.stop), systemImage: TaskAnswers.symbol(.stop)) }
                .accessibilityIdentifier("given.stop.\(row.id)")
        } label: {
            Image(systemName: "ellipsis")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: Metrics.touch, height: Metrics.touch)
                .contentShape(.rect)
        }
        .disabled(stopping == row.id)
        .padding(.trailing, -Space.s3)
        .accessibilityLabel("More for \(row.name)'s task")
        .accessibilityIdentifier("given.more.\(row.id)")
    }

    private func stop(_ id: String) {
        stopping = id
        Task {
            defer { stopping = nil }
            do { try await session.control(task: id, "stop") } catch { trouble = error.localizedDescription }
        }
    }

    /// A task the team doesn't hold yet (or before the team is read): a row in waiting, as tall as any other.
    private var waiting: some View {
        GivenRow(row: nil)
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

/// A task it gave as the card's row (its agent's still face, its name with how long it took or how it stands at the end of
/// the name's line, and what it did in a line, its verdict first in red where it didn't pass), or a task the team doesn't
/// hold yet (nil), in waiting. One layout for both, every line one line of text whether or not it has words yet, so a row
/// in waiting is exactly as tall as the row it becomes at every text size (GivenRowTests). At the accessibility sizes its
/// parts are a line each, and what it did has two.
struct GivenRow: View {
    let row: TasksGiven.Row?
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: Space.s1) {
                    HStack(spacing: Space.s2) {
                        face
                        whole(name, .footnote.weight(.semibold))
                    }
                    words.lineLimit(2, reservesSpace: true)
                    whole(end, .caption)
                }
                .padding(.vertical, Space.s2)
            } else {
                HStack(spacing: Space.s3) {
                    face
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                            name
                            Spacer(minLength: 0)
                            end.layoutPriority(1)
                        }
                        words.lineLimit(1)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: GivenCard.rowHeight, alignment: .leading)
    }

    /// A line whole on one line: shrunk to fit where it must be, in a line's full height whatever its size, so nothing moves.
    private func whole(_ text: some View, _ font: Font) -> some View {
        Text(" ").font(font).frame(maxWidth: .infinity, alignment: .leading).overlay(alignment: .leading) { text.minimumScaleFactor(0.5) }
    }

    private var face: some View {
        Group {
            if let row { AgentFace(id: row.assignee, profile: row.avatar, size: 24, dot: false) } else { Circle().fill(.quaternary) }
        }
        .frame(width: 24, height: 24)
    }

    private var name: some View {
        Text(row?.name ?? " ").font(.footnote.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
    }

    private var end: some View {
        Text(row.flatMap { $0.ends.isEmpty ? nil : $0.ends } ?? " ").font(.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(1)
    }

    private var words: some View {
        Text("\(row?.verdict.map { Text("\($0) · ").foregroundStyle(Color.danger) } ?? Text(""))\(row?.line ?? " ")")
            .font(.footnote)
            .foregroundStyle(.secondary)
            .overlay(alignment: .leading) {
                if row == nil { RoundedRectangle(cornerRadius: 4, style: .continuous).fill(.quaternary).frame(width: 140, height: 10) }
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
