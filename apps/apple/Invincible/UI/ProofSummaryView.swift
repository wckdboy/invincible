import SwiftUI

/*
 * A task's proof, summarised (DESIGN.md "The proof summary", Core/ProofSummary.swift; the owner's mockups as inspiration,
 * 29 November 2026: "the proof speaks first"): its verdict first, what it rests on and where its gates ran, a segment for
 * each check and how many passed, each gate and the review with its result word, what can make a pass say less, the
 * files it changed and Inspect diff, what it cost, and its one next step in the ink. On an iPhone in a sheet from its
 * proof line; on an iPad in its details beside the thread. Nothing in it moves.
 */
struct ProofSummaryView: View {
    let session: Session
    let task: TeamTask
    let thread: TaskThread
    /// Its next step, taken: run by whoever shows it (a sheet closes first).
    let act: (TaskCard.Action) -> Void
    @State private var inspecting = false
    @Environment(\.dynamicTypeSize) private var typeSize

    private var canAct: Bool { session.can("fleet:admin") && session.can("chat") }

    var body: some View {
        let agent = session.drawn(task.assignee)
        let name = agent?.name ?? session.team?.removed?.first { $0.id == task.assignee }?.name ?? task.assignee
        let proof = Steps.proof(status: task.status, gates: task.gates ?? [], thread.entries)
        let changes = thread.changes
        let files = changes.map { c in ProofSummary.Files(files: c.files.count, added: c.files.reduce(0) { $0 + ($1.added ?? 0) }, removed: c.files.reduce(0) { $0 + ($1.removed ?? 0) }) }
        let node = agent?.workspace.map { session.nodeName(of: $0.node) }
        let summary = ProofSummary.of(task, proof: proof, where: node, files: files)
        VStack(alignment: .leading, spacing: Space.s4) {
            head(summary, proven: Steps.verdict(status: task.status, verified: task.verified, error: task.error, record: task.record, facts: Steps.facts(record: task.record) ?? Steps.facts(proof))?.verdict == .proven)
            checks(summary)
            notes(summary)
            changed(summary, changes: changes, agent: agent)
            foot(summary)
        }
        .sheet(isPresented: $inspecting) { WorkspaceView(session: session, id: task.assignee, name: name, startOn: .changes) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("proof.summary")
    }

    /// PROOF, its verdict in its colour with its mark, what it rests on and where its gates ran, why, and its segments.
    private func head(_ s: ProofSummary, proven: Bool) -> some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            Eyebrow("Proof")
            HStack(spacing: Space.s2) {
                if let passed = s.passed { VerdictMark(passed: passed, proven: proven) }
                Text(s.headline)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(s.passed == false ? Color.danger : Color.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("proof.headline")
            }
            // What it rests on, and the node its gates ran on (a machine value: mono).
            Text("\(s.line)\(s.where.map { Text(" · on \(Text($0).font(.footnote.monospaced()).foregroundStyle(.primary))") } ?? Text(""))")
                .font(.footnote)
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let by = s.by {
                Text(Self.sentence(by)).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            segments(s).padding(.top, Space.s1)
        }
    }

    /// A segment for each check, its gates in order and then its review: the ink where it passed, red where it failed,
    /// half while it runs, empty while it waits; and how many passed, of them all.
    private func segments(_ s: ProofSummary) -> some View {
        HStack(spacing: Space.s3) {
            HStack(spacing: Space.s1) {
                ForEach(Array(s.segments.enumerated()), id: \.offset) { _, state in
                    Capsule()
                        .fill(state == .failed ? AnyShapeStyle(Color.danger) : state == .passed ? AnyShapeStyle(Color.ink) : AnyShapeStyle(.quaternary))
                        .overlay(alignment: .leading) {
                            if state == .running { Capsule().fill(Color.ink).scaleEffect(x: 0.5, anchor: .leading) }
                        }
                        .frame(height: 4)
                }
            }
            Text("\(s.done) / \(s.of)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(s.done) of \(s.of) checks passed")
    }

    /// Each check on a row: a gate's command in mono with its exit, time and first line, or the review with what the
    /// reviewer said; its result a word on the right.
    private func checks(_ s: ProofSummary) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(s.checks.enumerated()), id: \.offset) { index, check in
                if index > 0 { Divider() }
                CheckRow(check: check, large: typeSize.isAccessibilitySize)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Its checks")
    }

    /// What it was judged against (steered work), and what can make a pass say less.
    @ViewBuilder private func notes(_ s: ProofSummary) -> some View {
        let judged = SteerWords.judgedLine(Steps.judgedWith(thread.entries), steers: task.steers ?? [])
        if judged != nil || !s.caveats.isEmpty {
            VStack(alignment: .leading, spacing: Space.s2) {
                if let judged {
                    Label(judged, systemImage: "arrow.up").font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("task.judged")
                }
                ForEach(s.caveats, id: \.self) { line in
                    Label {
                        Text(line).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle").foregroundStyle(.secondary)
                    }
                    .font(.footnote)
                }
            }
        }
    }

    /// CHANGED FILES: the lines added and taken away, six files at most and then how many more, and Inspect diff.
    @ViewBuilder private func changed(_ s: ProofSummary, changes: TeamChangesView?, agent: Agent?) -> some View {
        if let files = s.files, files.files > 0 {
            VStack(alignment: .leading, spacing: Space.s1) {
                HStack(alignment: .firstTextBaseline) {
                    Eyebrow("Changed files")
                    Spacer(minLength: Space.s2)
                    // A diff's sums by their signs, in the page's greys (no green, no red: nothing here went wrong).
                    if let added = files.added, let removed = files.removed {
                        Text("+\(added) −\(removed)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                if let changes {
                    ForEach(changes.files.prefix(6), id: \.self) { file in
                        HStack(spacing: Space.s2) {
                            Image(systemName: "doc").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                            Text(file.path).font(.caption.monospaced()).lineLimit(typeSize.isAccessibilitySize ? 3 : 1).truncationMode(.middle)
                            Spacer(minLength: Space.s2)
                            Text(file.added.map { a in "+\(a) −\(file.removed ?? 0)" } ?? "binary").font(.caption).monospacedDigit().foregroundStyle(.secondary).fixedSize()
                        }
                        .frame(minHeight: 28)
                    }
                    if changes.files.count > 6 {
                        Text("and \(changes.files.count - 6) more").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                    }
                } else {
                    Text("\(files.files) file\(files.files == 1 ? "" : "s") kept").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                }
                if agent != nil, session.can("sandbox") {
                    Button { inspecting = true } label: {
                        HStack {
                            Text("Inspect diff").font(Typeset.row)
                            Spacer(minLength: Space.s2)
                            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .frame(minHeight: Metrics.touch)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("proof.diff")
                }
            }
        }
    }

    /// What it cost, and its one next step in the ink, full width: Ship it…, Give again…, Resume, Approve, or once shipped
    /// where its work went.
    @ViewBuilder private func foot(_ s: ProofSummary) -> some View {
        let cost = session.prices != nil || task.record == nil ? Steps.costWords(budgetUsd: task.budgetUsd, record: task.record, prices: session.prices ?? [:]) : ""
        let action = canAct ? Self.action(s.next, task: task) : nil
        VStack(alignment: .leading, spacing: Space.s3) {
            if !cost.isEmpty { Text(cost).font(.footnote).monospacedDigit().foregroundStyle(.secondary) }
            if let action {
                Button { act(action) } label: {
                    Text(TaskAnswers.title(action)).font(.body.weight(.semibold)).foregroundStyle(Prominent.label()).frame(maxWidth: .infinity, minHeight: Metrics.touch)
                }
                .buttonStyle(.glassProminent)
                .buttonBorderShape(.capsule)
                .accessibilityIdentifier("proof.next")
            } else if s.next == .shipped, let shipped = s.shipped, let url = URL(string: shipped.url) {
                // Once shipped, where its work went, in the ink: its one next step is to look at it.
                Link(destination: url) {
                    Label(shipped.text, systemImage: "arrow.up.right.square").font(.body.weight(.semibold)).foregroundStyle(Prominent.label()).frame(maxWidth: .infinity, minHeight: Metrics.touch)
                }
                .buttonStyle(.glassProminent)
                .buttonBorderShape(.capsule)
                .accessibilityIdentifier("proof.shipped")
            }
        }
    }

    /// Its next step as an answer of the thread's (nil: none, or a ship already on its way).
    @MainActor static func action(_ next: ProofSummary.Next?, task: TeamTask) -> TaskCard.Action? {
        switch next {
        case .ship: ShipHold.shared.offered(task.id) ? .ship : nil
        case .again: .again
        case .resume: .resume
        case .approve: .approve
        case .shipped, nil: nil
        }
    }

    /// Its reason as a sentence: its first letter a capital, a stop at its end.
    static func sentence(_ text: String) -> String {
        let first = text.prefix(1).uppercased() + text.dropFirst()
        return first.last.map { ".!?”".contains($0) } == true ? first : first + "."
    }
}

/// One check: its mark, what it is (a gate's command in mono), its facts, and its result as a word.
private struct CheckRow: View {
    let check: ProofSummary.Check
    let large: Bool
    /// Its mark's column, grown with its glyph.
    @ScaledMetric(relativeTo: .caption2) private var mark: CGFloat = 16

    var body: some View {
        let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s1)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.s2))
        layout {
            HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                Image(systemName: symbol).font(.caption2.weight(.bold)).foregroundStyle(tint).frame(width: mark).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: Space.line) {
                    Text(check.title)
                        .font(check.kind == .gate ? .caption.monospaced() : Typeset.row)
                        .lineLimit(large ? nil : 3)
                        .truncationMode(.middle)
                    if !check.facts.isEmpty {
                        Text(check.facts).font(.caption).monospacedDigit().foregroundStyle(.secondary).lineLimit(large ? nil : 3)
                    }
                }
            }
            if !large { Spacer(minLength: Space.s2) }
            Text(check.word.uppercased())
                .font(.caption2.weight(.semibold))
                .tracking(0.66)
                .foregroundStyle(word)
                .fixedSize()
                .padding(.leading, large ? mark + Space.s2 : 0)
        }
        .padding(.vertical, Space.s2)
        .frame(minHeight: Metrics.touch)
        .accessibilityElement(children: .combine)
    }

    private var symbol: String {
        switch check.state {
        case .passed: "checkmark"
        case .failed: "xmark"
        case .running: "play.fill"
        case .waiting: "clock"
        }
    }

    private var tint: Color { check.state == .failed ? .danger : check.state == .waiting ? .secondary : .primary }
    private var word: Color { check.state == .failed ? .danger : check.state == .waiting ? .secondary : .primary }
}

/// A verdict's mark: a tick in the ink where it was proven, a cross in red where it failed, a dash in grey otherwise. (Filled
/// with the app's own ink, never `.primary`: on a material, an iPad's details column or a half-height sheet, that is drawn
/// a vibrant grey, and proven read as not proven; 30 November 2026.)
struct VerdictMark: View {
    let passed: Bool
    var proven = false
    /// Its circle, grown with its glyph at the larger text sizes so the glyph stays inside it.
    @ScaledMetric(relativeTo: .caption) private var size: CGFloat = 22

    var body: some View {
        Image(systemName: proven ? "checkmark" : !passed ? "xmark" : "minus")
            .font(.caption.weight(.bold))
            .foregroundStyle(passed ? Color.onAccent : Color.white)
            .frame(width: size, height: size)
            .background(!passed ? Color.danger : proven ? Color.ink : Color.secondary, in: .circle)
            .accessibilityHidden(true)
    }
}

/// The proof's summary over the thread: an iPhone's (and a window too narrow for its details beside it).
struct ProofSheet: View {
    let session: Session
    let task: TeamTask
    let thread: TaskThread
    let act: (TaskCard.Action) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                ProofSummaryView(session: session, task: task, thread: thread, act: act)
                    .padding(.horizontal, Metrics.margin)
                    .padding(.vertical, Space.s3)
                    .readingWidth()
            }
            .navigationTitle(task.title)
            .inlineTitle()
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() }.accessibilityIdentifier("proof.close") } }
        }
        // Whole, its one next step in view, and on the page's own ground: a half-height sheet's glass greys the ink, so a
        // proven task's tick and segments read as not proven (30 November 2026).
        .presentationDetents([.large])
        .presentationBackground(.background)
        .presentationDragIndicator(.visible)
        .sheetSize(width: 460, height: 680)
    }
}
