import Foundation
import Testing
@testable import Invincible

/// What an agent said of its work, as its result (the PWA's lib/result.ts), held to every case of the vectors' `results`:
/// its headline, its line of detail and the rest, its first sentence (the given card's line) and its words plainly.
struct ResultWordsTests {
    private final class Token {}

    struct Case: Decodable {
        struct Result: Decodable { let headline: String?; let detail: String?; let rest: String? }
        let said: String
        let result: Result
        let first: String
        let plain: String
    }

    static let cases: [Case] = {
        struct Root: Decodable { let results: [Case] }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).results
    }()

    @Test func everyResultIsSplitAsTheWebSplitsIt() {
        #expect(Self.cases.count == 15)
        for item in Self.cases {
            let got = ResultWords.of(item.said)
            #expect(got.headline == item.result.headline, "headline: \(item.said)")
            #expect(got.detail == item.result.detail, "detail: \(item.said)")
            #expect(got.rest == item.result.rest, "rest: \(item.said)")
        }
    }

    @Test func itsFirstSentenceAndItsWordsPlainlyAreTheWebs() {
        for item in Self.cases {
            #expect(ResultWords.firstSentence(item.said) == item.first, "first: \(item.said)")
            #expect(ResultWords.plainLine(item.said) == item.plain, "plain: \(item.said)")
        }
    }
}
