import Foundation
import Testing
@testable import Invincible

/// The words every app says the same way, held to the vectors (apps/apple/scripts/vectors.ts): Settings' words, money
/// and its usage meter (lib/usage.ts), a rule's title and a hand-off's (lib/rules.ts, lib/grants.ts), and a task's one
/// word (lib/task-card.ts).
struct SharedWordsTests {
    private final class Token {}

    struct Words: Decodable {
        struct Permissions: Decodable {
            struct Rule: Decodable { let rule: RuleView.Rule; let sentence: String }
            struct Handoff: Decodable {
                struct Grant: Decodable { struct Node: Decodable { let id: String; let name: String }; let from: Node; let to: Node; let terms: HandoffGrantView.Terms? }
                let grant: Grant
                let title: String
                let terms: String
            }
            struct Title: Decodable { let name: String; let title: String }
            struct Said: Decodable { let scopes: String; let readOnly: String }
            struct Money: Decodable { let usd: Double; let words: String }
            struct Meter: Decodable {
                struct Reading: Decodable { let spentUsd: Double; let budgetUsd: Double?; let complete: Bool; var atMost: Bool? = nil; let tokens: Int }
                let meter: Reading
                let spent: String
                let budget: String
                let line: String
            }
            let rules: [Rule]
            let handoffs: [Handoff]
            let titles: [Title]
            let words: Said
            let money: [Money]
            let meters: [Meter]
        }
        struct Timelines: Decodable {
            struct Word: Decodable { let status: String; let word: String }
            let words: [Word]
        }
        let permissions: Permissions
        let timelines: Timelines
    }

    static let words: Words = {
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Words.self, from: Data(contentsOf: url))
    }()

    /// Settings' Permissions: a rule as a sentence, its name as you'd say it; a hand-off's title and terms.
    @Test func settingsSaysItsRulesAndHandOffsAsEveryAppDoes() {
        let permissions = Self.words.permissions
        for one in permissions.rules { #expect(Permissions.sentence(one.rule) == one.sentence, "\(one.rule.does)") }
        for one in permissions.titles { #expect(Permissions.title(rule: one.name) == one.title, "\(one.name)") }
        for one in permissions.handoffs {
            #expect(Permissions.title(from: one.grant.from.name, to: one.grant.to.name) == one.title)
            #expect(Permissions.terms(one.grant.terms) == one.terms, "\(one.title)")
        }
        #expect(SettingsWords.scopes == permissions.words.scopes)
        #expect(SettingsWords.readOnly == permissions.words.readOnly)
    }

    /// Money always in two decimals (a cent's fraction in four), rounded on the exact value, a true half up; the usage
    /// meter's figure, what is under it, and the two in one line, over budget said so.
    @Test func moneyIsSaidInTwoDecimalsAndOverBudgetSoAsEveryAppSaysIt() {
        let permissions = Self.words.permissions
        for one in permissions.money { #expect(Spend.moneyLabel(one.usd) == one.words, "\(one.usd)") }
        for one in permissions.meters {
            let m = one.meter
            #expect(Money.spent(m.spentUsd, complete: m.complete, atMost: m.atMost == true) == one.spent, "\(m.spentUsd) of \(String(describing: m.budgetUsd))")
            #expect(Money.budget(spentUsd: m.spentUsd, budgetUsd: m.budgetUsd, tokens: m.tokens) == one.budget, "\(m.spentUsd) of \(String(describing: m.budgetUsd))")
            #expect(Money.meterLine(spentUsd: m.spentUsd, complete: m.complete, atMost: m.atMost == true, budgetUsd: m.budgetUsd, tokens: m.tokens) == one.line, "\(m.spentUsd) of \(String(describing: m.budgetUsd))")
        }
    }

    /// A task's one grey word, for every status a task has.
    @Test func aTaskSaysWhereItStandsInOneWord() {
        let words = Self.words.timelines.words
        #expect(words.count == 7)
        for one in words { #expect(TaskCard.word(one.status) == one.word, "\(one.status)") }
    }
}
