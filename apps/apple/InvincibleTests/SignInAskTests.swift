import Foundation
import Testing
@testable import Invincible

/// A signed-in device's ask (SignInAsk) held to core's sign-in-ask.ts through the vectors' signInAsks, as Android's
/// SignInAskTest holds its own: the providers' names, every scope's words in their order, and each case's ask field by
/// field (nil for a device asking to join), whether this device may approve it included.
struct SignInAskTests {
    let v = Vectors.shared.signInAsks

    @Test func theProvidersAreCores() {
        #expect(SignInAsk.providers == v.providers)
    }

    @Test func everyScopesWordsAreCoresInTheirOrder() {
        #expect(SignInAsk.scopeWords.map(\.scope) == v.scopeWords.map(\.scope))
        #expect(SignInAsk.scopeWords.map(\.label) == v.scopeWords.map(\.label))
    }

    @Test func eachAskIsCoresFieldByField() throws {
        #expect(v.cases.count == 5)
        #expect(v.cases.contains { $0.holds == nil } && v.cases.contains { $0.ask == nil } && v.cases.contains { $0.ask?.mayApprove == false })
        for c in v.cases {
            let got = c.row.signInAsk(holds: c.holds)
            guard let want = c.ask else {
                #expect(got == nil, "\(c.row.name): a device asking to join")
                continue
            }
            let ask = try #require(got, "\(c.row.name) via \(c.row.via ?? "")")
            #expect(ask.line == want.line)
            #expect(ask.title == want.title)
            #expect(ask.asksFor == want.asksFor)
            #expect(ask.asks == want.asks)
            #expect(ask.approving == want.approving)
            #expect(ask.codeLine == want.codeLine)
            #expect(ask.mayApprove == want.mayApprove, "\(c.row.name), holding \(c.holds ?? [])")
        }
    }

    @Test func needsYouSaysItInThoseWordsNeverAsAskingToJoin() throws {
        for c in v.cases {
            if let want = c.ask {
                #expect(c.row.who == want.line && c.row.what == want.asks)
                #expect(!c.row.who.contains("asks to join"))
            } else {
                #expect(c.row.who == "A device asks to join" && c.row.what == c.row.name)
            }
        }
    }
}
