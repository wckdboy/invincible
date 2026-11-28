import Foundation

/// The usage meter, and what Settings says of itself, in every app's words (lib/usage.ts, held to the vectors'
/// `permissions`): its money in two decimals as every app says money (Spend.moneyLabel), and the meter against its budget,
/// over budget said so (the lead's word, 28 November 2026: "$36.6" was missing its cent, and "· spent" past the budget
/// read wrong).
enum Money {
    /// The usage meter's figure (lib/usage.ts spentWords): what this period came to, its bound first where it has one, a
    /// capital first (Spend.boundWord: "At least" where some calls had no price, "At most" where a handed task's was
    /// counted at its most, "About" where both); never of $0.
    static func spent(_ spentUsd: Double, complete: Bool, atMost: Bool = false) -> String {
        let bound = spentUsd == 0 ? "" : Spend.boundWord(lower: !complete, upper: atMost)
        return "\(bound.prefix(1).uppercased())\(bound.dropFirst())\(Spend.moneyLabel(spentUsd))"
    }

    /// Under the figure: of what budget, then what is left, all of it spent, or over budget; with no budget, its tokens.
    static func budget(spentUsd: Double, budgetUsd: Double?, tokens: Int) -> String {
        guard let budgetUsd else { return "\(Self.tokens(tokens)) tokens · no budget" }
        let of = "of \(Spend.moneyLabel(budgetUsd))"
        if spentUsd > budgetUsd { return "\(of) · over budget" }
        if spentUsd == budgetUsd { return "\(of) · all spent" }
        return "\(of) · \(Spend.moneyLabel(budgetUsd - spentUsd)) left"
    }

    /// Tokens as the node's own lines say them (core's spend.ts tokensLabel): "8,200", "84.5k", "1.20M".
    static func tokens(_ n: Int) -> String {
        if n < 10_000 { return n.formatted(.number.locale(Locale(identifier: "en_US"))) }
        if n < 1_000_000 { return "\(Spend.fixed(Double(n) / 1000, n < 100_000 ? 1 : 0))k" }
        return "\(Spend.fixed(Double(n) / 1_000_000, n < 10_000_000 ? 2 : 1))M"
    }

    /// The usage meter in one line, as Settings' Providers says it in every app: the two together.
    static func meterLine(spentUsd: Double, complete: Bool, atMost: Bool = false, budgetUsd: Double?, tokens: Int) -> String {
        "\(spent(spentUsd, complete: complete, atMost: atMost))\(budgetUsd == nil ? " · " : " ")\(budget(spentUsd: spentUsd, budgetUsd: budgetUsd, tokens: tokens))"
    }
}

/// Settings' own words in every app (lib/usage.ts SETTINGS_WORDS): what this device may do ("Can do": "May" read as the
/// month), and what a read-only page says of itself in its one line.
enum SettingsWords {
    static let scopes = "Can do"
    static let readOnly = "Read-only for now: adding and changing come next."
}
