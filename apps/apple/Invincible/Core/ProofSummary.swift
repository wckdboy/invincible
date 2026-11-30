import Foundation

/// A task's proof, summarised (the PWA's lib/proof.ts; the owner's mockups as inspiration, 29 November 2026: "the proof
/// speaks first"): what a phone's proof sheet and a tablet's details open on, calm and in one place. Pure, held to the
/// web's words and fields by the vectors' `proofSummaries` (ProofSummaryTests).
///
/// - Its headline is its verdict (Steps.verdict, through its seal): never "All checks passed" over gates that proved
///   nothing. While it is in hand, what it is checking.
/// - A line of what it rests on: its gates counted, and what its reviewer did.
/// - A segment for each check, its gates in order and then its review, and how many passed of them all.
/// - Each check with its result in a word; what can make a pass say less (caveats); what it changed, where the caller
///   knows; and its one next step.
struct ProofSummary: Equatable, Sendable {
    enum Kind: String, Sendable { case gate, review }
    enum Next: String, Sendable { case ship, again, resume, approve, shipped }

    struct Check: Equatable, Sendable {
        let kind: Kind
        /// A gate's command whole (drawn in mono), or "Independent review".
        let title: String
        /// A gate's exit, its time and the first thing it said; the review's words, or that it wasn't reached.
        let facts: String
        /// Its result in a word: Passed, Failed, Running, Next, Not run; for the review Passed, Sent back, Reading, Waits,
        /// Not reached.
        let word: String
        let state: Steps.GateState
    }

    /// What it changed: files, lines added and lines taken away (nil: not known here).
    struct Files: Equatable, Sendable {
        let files: Int
        let added: Int?
        let removed: Int?
    }

    struct Shipped: Equatable, Sendable {
        let text: String
        let url: String
    }

    /// Its verdict (Proven, Reviewed, not proven, Failed · gate 2, Sent back, Stopped…), or what it is checking in hand.
    let headline: String
    /// Whether it ended passed (its verdict's mark), or nil while it is in hand.
    let passed: Bool?
    /// What its verdict rests on, in words, or why it didn't pass; nil while it is in hand.
    let by: String?
    /// What it rests on: "2 of 2 gates passed · reviewer passed it".
    let line: String
    /// Where its gates ran (a node's name, said in mono), when the caller knows.
    let `where`: String?
    let segments: [Steps.GateState]
    /// How many of its checks passed, of all of them.
    let done: Int
    let of: Int
    let checks: [Check]
    let caveats: [String]
    let files: Files?
    /// Where its work went, once shipped, in the ship mark's own words and to its address (nil: not shipped).
    let shipped: Shipped?
    /// Its one next step (nil: none).
    let next: Next?

    private static let reviewerLine = ["passed": "reviewer passed it", "sent back": "reviewer sent it back", "reading": "reviewer is reading it", "waits": "reviewer waits for the gates", "none": "reviewer not reached"]
    private static let reviewState: [String: Steps.GateState] = ["passed": .passed, "sent back": .failed, "reading": .running, "waits": .waiting, "none": .waiting]
    private static let reviewWord = ["passed": "Passed", "sent back": "Sent back", "reading": "Reading", "waits": "Waits", "none": "Not reached"]

    private static func inHand(_ status: String) -> Bool { status == "proposed" || status == "queued" || status == "running" }

    /// A duration as lib/time.ts duration() says it: "340 ms", "1.2 s", "10 s", "2 min 5 s", "1 h 3 min".
    static func duration(_ ms: Double) -> String {
        let minute = 60_000.0, hour = 3_600_000.0
        if ms < 1_000 { return "\(Int(max(0, ms.jsRounded))) ms" }
        if ms < minute { return "\(Spend.fixed(ms / 1000, ms < 10_000 ? 1 : 0)) s" }
        if ms < hour {
            let s = Int((ms.truncatingRemainder(dividingBy: minute) / 1000).jsRounded)
            let m = Int((ms / minute).rounded(.down))
            return s > 0 ? "\(m) min \(s) s" : "\(m) min"
        }
        let m = Int((ms.truncatingRemainder(dividingBy: hour) / minute).jsRounded)
        let h = Int((ms / hour).rounded(.down))
        return m > 0 ? "\(h) h \(m) min" : "\(h) h"
    }

    /// What a task's details say under its summary, each thing once: its cost is the summary's, and so is where its work
    /// went, or that it is there to ship; the rest of where its work goes ("Nothing to ship: no repository", "Onto
    /// fix/dates when verified") is the details' alone. Without the summary, both are the details'.
    static func detailsSay(_ task: TeamTask, summarised: Bool, canAct: Bool = true) -> (cost: Bool, ship: Bool) {
        guard summarised else { return (cost: true, ship: true) }
        let said = task.shipped != nil || (canAct && TaskCard.answers(task).prominent == .ship)
        return (cost: false, ship: !said)
    }

    /// What the verdict rests on (lib/steps.ts proofSeal).
    static func seal(_ task: TeamTask, facts: Steps.Facts?, why: String) -> (word: String, by: String, passed: Bool)? {
        guard let verdict = Steps.verdict(status: task.status, verified: task.verified, error: task.error, record: task.record, facts: facts) else { return nil }
        switch verdict.verdict {
        case .proven: return (verdict.word, "a gate that failed before the work passes now, and a reviewer that didn't write it passed it", true)
        case .reviewed: return (verdict.word, "its reviewer passed it; what its gates can't show is said below", true)
        default:
            // Its why, beside its word, never that word again ("" where the why says only the word).
            return (verdict.word, why.isEmpty ? "its gates or the review did not pass" : TaskCard.because(why, verdict: verdict.word) ?? "", false)
        }
    }

    /// `where`: the node its gates ran on; `files`: what it changed, as its changes were read (else what it kept).
    static func of(_ task: TeamTask, proof: Steps.Proof, where node: String? = nil, files known: Files? = nil) -> ProofSummary {
        let running = task.status == "running"
        func gateWord(_ state: Steps.GateState) -> String {
            switch state {
            case .passed: "Passed"
            case .failed: "Failed"
            case .running: "Running"
            case .waiting: running ? "Next" : "Not run"
            }
        }
        var checks: [Check] = proof.gates.map { gate in
            let facts = gate.exit.map { exit in
                ["exit \(exit)", gate.ms.flatMap { $0 >= 1 ? duration($0) : nil }, gate.said.isEmpty ? nil : gate.said].compactMap(\.self).joined(separator: " · ")
            } ?? ""
            return Check(kind: .gate, title: gate.command, facts: facts, word: gateWord(gate.state), state: gate.state)
        }
        let notes = proof.review.flatMap { review in
            review.notes.components(separatedBy: "\n").first { !Markdown.trim($0).isEmpty }.map { String(decoding: Array(Markdown.trim($0).utf16.prefix(200)), as: UTF16.self) }
        } ?? ""
        checks.append(Check(
            kind: .review,
            title: "Independent review",
            facts: [proof.sameModel ? "by the same model that did the work" : nil, notes.isEmpty ? nil : "“\(notes)”"].compactMap(\.self).joined(separator: " · "),
            word: reviewWord[proof.reviewer] ?? "Not reached",
            state: reviewState[proof.reviewer] ?? .waiting
        ))

        let verified = task.status == "done" && task.verified
        let seal = inHand(task.status) ? nil : seal(task, facts: Steps.facts(record: task.record) ?? Steps.facts(proof), why: TaskCard.end(task)?.why ?? "")
        let headline = seal?.word ?? (proof.reviewer == "reading" ? "The reviewer is reading it" : proof.gates.contains { $0.state == .running } ? "Running its gates" : "Not checked yet")
        let caveats = [
            proof.provesNothing ? (verified ? "Each gate passed before the work too, so none shows it was done: the reviewer decided alone." : "Each gate passes before any work, so none can show this work was done.") : nil,
            proof.gates.isEmpty && verified ? "No commands were given to prove it: the reviewer decided alone." : nil,
        ].compactMap(\.self)
        let counted = proof.gates.isEmpty ? "No gates" : "\(proof.passed) of \(proof.gates.count) \(proof.gates.count == 1 ? "gate" : "gates") passed"
        let answer = TaskCard.answers(task).prominent
        let next: Next? = switch answer {
        case _ where task.shipped != nil: .shipped
        case .ship: .ship
        case .again: .again
        case .resume: .resume
        case .approve: .approve
        default: nil
        }
        return ProofSummary(
            headline: headline,
            passed: seal?.passed,
            by: seal.flatMap { $0.by.isEmpty ? nil : $0.by },
            line: "\(counted) · \(reviewerLine[proof.reviewer] ?? proof.reviewer)",
            where: node,
            segments: checks.map(\.state),
            done: checks.filter { $0.state == .passed }.count,
            of: checks.count,
            checks: checks,
            caveats: caveats,
            files: known ?? task.changes.map { Files(files: $0.files, added: nil, removed: nil) },
            shipped: TaskCard.shipped(task).map { Shipped(text: $0.text, url: $0.url) },
            next: next
        )
    }
}
