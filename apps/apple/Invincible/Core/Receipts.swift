import Foundation

/// A receipt: after a ship or an approval, one card saying what was done, by whom, with what proof and at what cost (the
/// PWA's lib/receipt.ts; DESIGN.md "The receipt"). Pure, held to the vectors' `receipts` (ships, marks and actions) by
/// ReceiptsTests. Drawn by ReceiptCard: in a task's thread (a ship), and in Needs you's recent decisions (an approval sent,
/// or failed).
enum Receipts {
    struct Row: Equatable, Sendable {
        let label: String
        let value: String
        /// A machine value (a repository, a machine's status line): drawn in mono (DESIGN.md, Type).
        let tech: Bool
    }

    struct Link: Equatable, Sendable {
        let url: String
        let text: String
    }

    struct Receipt: Equatable, Sendable {
        /// What was done: "Pull request #128", "Its pull request", "Sent: its branch", "Sent", "Failed".
        let title: String
        let passed: Bool
        /// What it was, in a line: "Restore the last workspace", "github.create_pull_request → acme/polykrom".
        let line: String?
        let rows: [Row]
        let link: Link?
    }

    /// The fleet's devices as a receipt needs them (`GET /api/fleet`): each one's name by its id.
    struct Devices: Decodable, Sendable, Equatable {
        struct Device: Decodable, Sendable, Equatable { let id: String; let name: String }
        let devices: [Device]
        var names: [String: String] { Dictionary(devices.map { ($0.id, $0.name) }) { first, _ in first } }
    }

    /// The device an approval was answered from, by name: as the fleet names it, where its names are known; this one as
    /// what it is ("this iPhone") until they are; nil for another, until they are (the receipt says "by you" alone).
    static func device(_ id: String, names: [String: String], own: String?, kind: String) -> String? {
        if let name = names[id], !name.isEmpty { return name }
        return id == own ? "this \(kind)" : nil
    }

    /// owner/repo from a pull request's or a branch's address on GitHub (nil: elsewhere).
    static func repo(of url: String) -> String? {
        url.firstMatch(of: #/^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)\/(pull\/[0-9]+|tree\/)/#).map { String($0.1) }
    }

    /// What a shipped task cost, as its receipt says it: the figure at your prices against its budget where its calls'
    /// spend is known; else what isn't known yet beside its budget ("not counted yet · budget $3.00"; "no price yet" for a
    /// model you have no price for), never "spend unknown of $3.00"; then how long it ran.
    static func cost(_ task: TeamTask, prices: Spend.Prices) -> String {
        let budget = task.budgetUsd.map(Spend.moneyLabel)
        guard let record = task.record else { return ["not counted yet", budget.map { "budget \($0)" }].compactMap(\.self).joined(separator: " · ") }
        let total = Spend.total(record.spent)
        let cost = Spend.cost(record.spent, prices)
        let known = total.calls > 0 && total.unknown < total.calls && cost.unpriced.isEmpty
        let money = total.calls == 0 ? "no model calls"
            : total.unknown == total.calls ? "not counted yet"
            : !cost.unpriced.isEmpty ? "no price yet"
            : "\(Spend.boundWord(lower: !cost.complete, upper: cost.atMost))\(Spend.moneyLabel(cost.usd))\(budget.map { " of \($0)" } ?? "")"
        let ran = record.endedAt - record.startedAt
        return [money, !known ? budget.map { "budget \($0)" } : nil, ran >= 500 ? Steps.workedFor(ran) : nil].compactMap(\.self).joined(separator: " · ")
    }

    /// A task's work shipped: where it went, whose work it was, its proof, what it cost (where your prices are known: nil,
    /// not yet) and its repository. Nil: not shipped.
    static func ship(_ task: TeamTask, agent: String, prices: Spend.Prices?) -> Receipt? {
        guard let shipped = task.shipped, let went = TaskCard.shipped(task) else { return nil }
        let proof = Steps.proofLine(status: task.status, verified: task.verified, error: task.error, record: task.record)
        let cost = prices.map { Self.cost(task, prices: $0) } ?? ""
        let repo = repo(of: shipped.url)
        var rows = [Row(label: "Work", value: "\(agent)'s", tech: false)]
        if let proof, !proof.isEmpty { rows.append(Row(label: "Proof", value: proof, tech: false)) }
        // (Money and a time: the sans, with tabular figures. Its repository is the machine value here.)
        if !cost.isEmpty { rows.append(Row(label: "Cost", value: cost, tech: false)) }
        if let repo { rows.append(Row(label: "Where", value: repo, tech: true)) }
        return Receipt(title: went.text, passed: true, line: task.title, rows: rows, link: Link(url: went.url, text: shipped.pull == false ? "Open its branch" : "Open pull request"))
    }

    /// A ship's receipt as its task's thread draws it. Where its details can be beside the thread (`wide`), it says where the
    /// work went and whose it was, not its proof, which the thread's line says right above it, or, its details open
    /// (`beside`), the summary beside it, which has its cost too: each thing once on the screen (30 November 2026). An
    /// iPhone's is whole.
    static func inThread(_ receipt: Receipt, wide: Bool, beside: Bool) -> Receipt {
        guard wide else { return receipt }
        let said: Set<String> = beside ? ["Proof", "Cost"] : ["Proof"]
        return Receipt(title: receipt.title, passed: receipt.passed, line: receipt.line, rows: receipt.rows.filter { !said.contains($0.label) }, link: receipt.link)
    }

    /// Who asked for an action, as a person says it: an agent by its name, a loop, a run, an arm or a node of yours by
    /// theirs, else your agent.
    private static func askedBy(_ by: String, agent: (String) -> String?) -> String {
        if let own = Roster.agentOfCaller(by) { return agent(own) ?? own }
        let parts = by.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let words = ["loop": "the loop", "run": "the run", "arm": "the arm", "node": "the node"]
        let who = parts.count > 1 ? parts[1] : ""
        guard let label = words[parts[0]], !who.isEmpty else { return "your agent" }
        return "\(label) \(who)"
    }

    /// An approval that was sent (or failed, or may have gone through): what it did and to what, who asked, who approved it, the first line of its
    /// receipt as proof, and what you said with your answer. Nil: not sent (waiting, declined, expired, lapsed, or
    /// approved and on its way).
    static func action(_ action: ActionView, device: (String) -> String?, agent: (String) -> String?) -> Receipt? {
        guard action.state == "done" || action.state == "failed" else { return nil }
        let approved: String
        if let order = action.order {
            approved = "by your standing order “\(order.label)”"
        } else if action.approvedItself == true {
            approved = "by your agent itself, as its to approve"
        } else if let via = action.decidedVia, !via.isEmpty, let name = device(via), !name.isEmpty {
            approved = "by you, from \(name)"
        } else {
            approved = "by you"
        }
        let proof = (action.receipt ?? "").components(separatedBy: "\n").map(Markdown.trim).first { !$0.isEmpty } ?? ""
        // Its outcome unknown, it is neither sent nor failed: it may have gone through, and says why nobody knows.
        let unknown = action.outcome == "unknown"
        let why = "outcome unknown: "
        func cut(_ words: some StringProtocol) -> String { String(decoding: Array(words.utf16.prefix(200)), as: UTF16.self) }
        var rows = [Row(label: "Asked by", value: askedBy(action.by, agent: agent), tech: false), Row(label: "Approved", value: approved, tech: false)]
        if !proof.isEmpty {
            rows.append(unknown ? Row(label: "Why", value: cut(proof.hasPrefix(why) ? proof.dropFirst(why.count) : proof[...]), tech: false) : Row(label: "Proof", value: cut(proof), tech: true))
        }
        // What you said with your answer; for one you edited, which it was sent as; for one it approved itself, why.
        if let note = action.note, !note.isEmpty { rows.append(Row(label: "Said", value: note, tech: false)) }
        return Receipt(title: action.state == "done" ? "Sent" : unknown ? "It may have gone through" : "Failed", passed: action.state == "done", line: "\(action.connector).\(action.tool) → \(action.target)", rows: rows, link: nil)
    }
}
