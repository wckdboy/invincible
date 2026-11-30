import Foundation

/// A run's timeline: the tasks one answer of your agent gave, as a bar for each agent over the run's own time, and the
/// run's events with their times (the PWA's lib/run-timeline.ts; the owner's mockups, as inspiration, 29 November 2026).
/// Opened from the card of the tasks it gave (GivenCard). Pure, held to the vectors' `runTimelines` (RunTimelineTests).
/// Nothing in it moves: work in hand runs to the moment it was drawn, and is drawn again as the team moves on.
struct RunTimeline: Equatable, Sendable {
    enum Tone: String, Sendable { case passed, failed, work, waiting }
    enum EventTone: String, Sendable { case neutral, passed, failed }

    /// One agent's bar: where it begins and ends along the run, 0 to 1 (from when its run began, else when it was given,
    /// to when it ended, else now; queued work is a mark where it was given), and how long its run took ("42s") or how
    /// it stands ("Working", "Queued").
    struct Bar: Equatable, Sendable, Identifiable {
        let id: String
        let assignee: String
        let name: String
        let avatar: JSONValue?
        let x0: Double
        let x1: Double
        let label: String
        let tone: Tone
    }

    /// One event: when, its time on the clock ("09:40:23"), whose, and what.
    struct Event: Equatable, Sendable {
        let at: Double
        let time: String
        let who: String
        let text: String
        let tone: EventTone
    }

    struct Tick: Equatable, Sendable {
        let x: Double
        let label: String
    }

    let from: Double
    let to: Double
    /// The run's length in words ("6m 12s").
    let span: String
    /// Five marks along it, at each quarter, saying the time since it began.
    let ticks: [Tick]
    let bars: [Bar]
    let events: [Event]

    /// A length of time as the timeline's marks say it: "0s", "15s", "1m 30s", "1h 30m".
    static func spanWords(_ ms: Double) -> String {
        let s = Int((max(0, ms) / 1000).rounded(.down))
        if s < 60 { return "\(s)s" }
        if s < 3600 { return s % 60 != 0 ? "\(s / 60)m \(s % 60)s" : "\(s / 60)m" }
        let m = (s / 60) % 60
        return m != 0 ? "\(s / 3600)h \(m)m" : "\(s / 3600)h"
    }

    private static func inHand(_ status: String) -> (label: String, tone: Tone)? {
        switch status {
        case "running": ("Working", .work)
        case "queued": ("Queued", .waiting)
        case "proposed": ("Asks you", .waiting)
        default: nil
        }
    }

    /// The clock an event's time is said by: hours, minutes and seconds, 24 hours, in the zone given.
    private static func clock(_ zone: TimeZone) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        f.timeZone = zone
        f.dateFormat = "HH:mm:ss"
        return f
    }

    static func of(_ ids: [String], tasks all: [TeamTask], agents: [TasksGiven.Face], now: Double, zone: TimeZone = .current, primary: @autoclosure () -> String = Primary.name) -> RunTimeline {
        let tasks = ids.flatMap { id in all.filter { $0.id == id } }
        func name(_ id: String) -> String { agents.first { $0.id == id }?.name ?? id }
        func given(_ task: TeamTask) -> Double { task.createdAt ?? task.updatedAt }
        func waits(_ task: TeamTask) -> Bool { inHand(task.status)?.tone == .waiting }
        func begun(_ task: TeamTask) -> Double { task.record?.startedAt ?? given(task) }
        func ended(_ task: TeamTask) -> Double { waits(task) ? given(task) : task.record?.endedAt ?? (task.status == "running" ? now : task.updatedAt) }
        let from = tasks.map(given).min() ?? now
        let to = tasks.isEmpty ? now : max(from, tasks.map { $0.status == "running" || waits($0) ? now : ended($0) }.max() ?? from)
        let span = max(1, to - from)
        func along(_ at: Double) -> Double { min(1, max(0, (at - from) / span)) }
        let bars = tasks.map { task in
            let hand = inHand(task.status)
            let passed = task.status == "done" && task.verified
            return Bar(
                id: task.id,
                assignee: task.assignee,
                name: name(task.assignee),
                avatar: agents.first { $0.id == task.assignee }?.avatar,
                x0: along(hand?.tone == .waiting ? given(task) : begun(task)),
                x1: along(ended(task)),
                label: hand?.label ?? task.record.map { spanWords($0.endedAt - $0.startedAt) } ?? "",
                tone: hand?.tone ?? (passed ? .passed : .failed)
            )
        }
        var events: [Event] = []
        for task in tasks {
            let who = name(task.assignee)
            events.append(Event(at: given(task), time: "", who: who, text: "Given “\(task.title)”", tone: .neutral))
            if let record = task.record { events.append(Event(at: record.startedAt, time: "", who: who, text: "Began", tone: .neutral)) }
            for steer in task.steers ?? [] {
                let line = String(decoding: Array(steer.text.components(separatedBy: "\n")[0].utf16.prefix(160)), as: UTF16.self)
                events.append(Event(at: steer.at, time: "", who: who, text: "\(steer.by == "owner" ? "You" : primary()): \(line)", tone: .neutral))
            }
            if let record = task.record, inHand(task.status) == nil {
                let passed = task.status == "done" && task.verified
                let word = Steps.verdict(status: task.status, verified: task.verified, error: task.error, record: record, facts: Steps.facts(record: record))?.word ?? (passed ? "Reviewed" : "Not verified")
                events.append(Event(at: record.endedAt, time: "", who: who, text: "Ended · \(word)", tone: passed ? .passed : .failed))
            }
        }
        // (A stable sort: at the same moment, in the order each task's own events came.)
        let clock = clock(zone)
        let timed = events.enumerated().sorted { $0.element.at != $1.element.at ? $0.element.at < $1.element.at : $0.offset < $1.offset }.map { pair in
            let event = pair.element
            return Event(at: event.at, time: clock.string(from: Date(timeIntervalSince1970: event.at / 1000)), who: event.who, text: event.text, tone: event.tone)
        }
        return RunTimeline(from: from, to: to, span: spanWords(to - from), ticks: [0, 0.25, 0.5, 0.75, 1].map { Tick(x: $0, label: spanWords(span * $0)) }, bars: bars, events: timed)
    }
}
