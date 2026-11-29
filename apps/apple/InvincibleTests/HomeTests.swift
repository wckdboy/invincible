import Foundation
import Testing
@testable import Invincible

/// Home as a chat app's list (the owner's word of 28 November 2026: Grok Bot's look): your agent pinned first, then the
/// agents and the rooms as every app orders them (the vectors), your agent's line, search, and what waits on you in whose
/// chat.
struct HomeTests {
    let agents = Vectors.shared.agents

    private func primary(needs: Int = 0) -> Home.Row {
        Home.Row(kind: .primary, id: Primary.handle, name: "Your agent", line: "Start a chat", at: nil, count: needs, standing: .resting)
    }

    /// The list as every app holds it (the PWA's lib/roster.ts homeRows, by the vectors' agents.home, rooms.home and
    /// unread.home): each agent's and room's key, when it last did something and its count, the latest first, two at
    /// the same moment by their keys.
    @Test func theListIsTheVectorsRowsInTheirOrder() throws {
        let vectors = Vectors.shared
        let cases: [(String, TeamSnapshot, [Ask], [Vectors.HomeRow])] = [
            ("agents", vectors.agents.snapshot, vectors.agents.asks, vectors.agents.home),
            ("rooms", vectors.rooms.snapshot, [], vectors.rooms.home),
            ("unread", vectors.unread.snapshot, [], vectors.unread.home),
        ]
        for (name, snapshot, asks, want) in cases {
            let rows = Home.rows(snapshot: snapshot, asks: asks, now: vectors.agents.now)
            let got = rows.map { Vectors.HomeRow(key: $0.key, at: $0.at ?? 0, count: $0.count) }
            #expect(got == want, "\(name): \(got) against \(want)")
        }
    }

    /// The list's times as every app says them (lib/time.ts listTime, by the vectors' listTimes): the clock today,
    /// Yesterday, the weekday's name within the week, then the date in numbers, by the calendar there; and a phone in
    /// Danish says them in the app's English with Denmark's clock and dates.
    @Test func theListsTimesAreAChatAppsAsEveryAppSaysThem() throws {
        let times = Vectors.shared.listTimes
        let zone = try #require(TimeZone(identifier: times.zone))
        for item in times.cases {
            #expect(ListTime.words(item.at, now: times.now, zone: zone, device: Locale(identifier: times.locale)) == item.words, "\(times.locale) \(item.at)")
        }
        #expect(!times.devices.isEmpty)
        for device in times.devices {
            let speaking = ListTime.speaking(Locale(identifier: device.device))
            #expect("\(speaking.language.languageCode?.identifier ?? "")-\(speaking.region?.identifier ?? "")" == device.locale)
            for item in device.cases {
                #expect(ListTime.words(item.at, now: times.now, zone: zone, device: Locale(identifier: device.device)) == item.words, "\(device.device) \(item.at)")
            }
        }
    }

    /// Your agent's line as every app says it (lib/roster.ts homePrimaryLine, by the vectors' homePrimary): what it is
    /// doing, an answer unread, else your chat's latest words or its title, never what waits on you.
    @Test func yourAgentsLineIsTheOneEveryAppSays() {
        let cases = Vectors.shared.homePrimary
        #expect(!cases.isEmpty)
        for item in cases {
            let work = PrimaryWork(answering: item.answering, step: item.step, turns: item.turns, runs: item.runs, unread: item.unread)
            #expect(Home.primaryLine(work, latest: item.latest, title: item.title) == item.line, "\(item)")
        }
    }

    #if os(iOS)
    @MainActor @Test func whatWaitsOnYouIsAnsweredInTheChatItWaitsIn() {
        let decisions = [
            Decision(id: "action:a", lead: .agent(id: "builder", avatar: nil), who: "", what: "", answer: nil, rest: [], open: {}),
            Decision(id: "task:t", lead: .agent(id: "builder", avatar: nil), who: "", what: "", answer: nil, rest: [], open: {}),
            Decision(id: "pairing:p", lead: .symbol("iphone"), who: "", what: "", answer: nil, rest: [], open: {}),
            Decision(id: "key:k", lead: .symbol("key"), who: "", what: "", answer: nil, rest: [], open: {}),
        ]
        // In a chat: an agent's own approvals (its proposals are answered on its tasks' rows there); everything that is no
        // agent's in your agent's.
        #expect(NeedsCard.mine(decisions, agent: "builder").map(\.id) == ["action:a"])
        #expect(NeedsCard.mine(decisions, agent: nil).map(\.id) == ["pairing:p", "key:k"])
        #expect(NeedsCard.mine(decisions, agent: "writer").isEmpty)
    }
    #endif

    @Test func yourAgentsLineSaysWhatItIsDoingElseWhatWasLastSaid() {
        #expect(Home.primaryLine(PrimaryWork(answering: true, step: "Reading sync.ts"), latest: nil, title: nil) == "Reading sync.ts")
        #expect(Home.primaryLine(PrimaryWork(answering: true), latest: nil, title: nil) == "Writing…")
        #expect(Home.primaryLine(PrimaryWork(turns: ["Fix sync"]), latest: nil, title: nil) == "Working in “Fix sync”")
        #expect(Home.primaryLine(PrimaryWork(turns: ["a"], runs: ["b"]), latest: nil, title: nil) == "Working on 2 things")
        #expect(Home.primaryLine(PrimaryWork(unread: ["The release"]), latest: nil, title: nil) == "New answer in “The release”")
        // What waits on you is the row's count, never said again in its line.
        #expect(Home.primaryLine(PrimaryWork(needs: 3), latest: "## Done\nThe board is green.", title: "Release") == "Done")
        #expect(Home.primaryLine(PrimaryWork(), latest: nil, title: "Release") == "Release")
        #expect(Home.primaryLine(PrimaryWork(), latest: nil, title: nil) == "Start a chat")
    }

    @Test func searchFindsRowsByTheirNameOrLineYourAgentAmongThem() {
        let rows = [
            primary(),
            Home.Row(kind: .agent, id: "builder", name: "Builder", line: "Sync survives a dropped connection", at: 2, count: 0, standing: .working),
            Home.Row(kind: .room, id: "room-1", name: "Release", line: "Ops · Ship 0.4", at: 1, count: 1, standing: .needs),
        ]
        #expect(Home.filter(rows, query: "").count == 3)
        #expect(Home.filter(rows, query: "sync").map(\.id) == ["builder"])
        #expect(Home.filter(rows, query: "RELEASE ship").map(\.id) == ["room-1"])
        #expect(Home.filter(rows, query: "your").map(\.id) == [Primary.handle])
        #expect(Home.filter(rows, query: "nothing like it").isEmpty)
    }

    @Test func aRuleIsSaidAsTheWebSaysIt() {
        #expect(Permissions.sentence(.init(does: "halt", words: ["*.lock"])) == "Halts the work when a word matches *.lock.")
        #expect(Permissions.sentence(.init(does: "refuse", words: [".env*", "migrations/**", "rm"])) == "Refuses the command when a word matches .env*, migrations/** or rm.")
        #expect(Permissions.sentence(.init(does: "check", words: ["*.ts"], run: "bunx tsc --noEmit")) == "Runs bunx tsc --noEmit after a command that succeeds, when a word matches *.ts.")
        #expect(Permissions.sentence(.init(does: "tell", words: [], contains: "deploy")) == "Tells you when a command has run, when it holds “deploy”.")
        #expect(Permissions.sentence(.init(does: "halt", words: ["git"], contains: "push --force")) == "Halts the work when a word matches git and it holds “push --force”.")
    }

    @Test func aSeatAndAGrantAreReadAsTheNodeWritesThem() throws {
        let seat = try JSONDecoder().decode(SeatView.self, from: Data(#"{"id":"seat-1","kind":"claude-subscription","vendor":"anthropic","label":"Claude","node":"n_a","provider":null,"runs":2,"plan":"max","method":null,"state":{"is":"ready","renewBy":null},"windows":[],"serves":[]}"#.utf8))
        #expect(seat.kindWords == "Claude plan")
        #expect(seat.stateWords == "Signed in · max")
        let grant = try JSONDecoder().decode(HandoffGrantView.self, from: Data(#"{"from":{"id":"n_a","name":"keep"},"to":{"id":"n_b","name":"ultra"},"terms":{"agents":["builder"],"budgetUsdPerDay":5},"via":null,"at":1,"by":{"id":"n_a","name":"keep"}}"#.utf8))
        #expect(Permissions.terms(grant) == "To builder · up to $5.00 a day")
        // One that names the coding tool its hand-offs run on (with none: the native tools loop, unsaid).
        let named = try JSONDecoder().decode(HandoffGrantView.self, from: Data(#"{"from":{"id":"n_a","name":"keep"},"to":{"id":"n_b","name":"ultra"},"terms":{"agents":["builder"],"budgetUsdPerDay":5,"harness":"codex"},"via":null,"at":1,"by":{"id":"n_a","name":"keep"}}"#.utf8))
        #expect(Permissions.terms(named) == "To builder · up to $5.00 a day · on Codex")
        let rules = try JSONDecoder().decode([RuleView].self, from: Data(#"[{"name":"locks","rule":{"on":"command","does":"halt","words":["*.lock"]},"setAt":1,"setVia":null},{"name":"newer","rule":null,"setAt":2,"setVia":"d_x"}]"#.utf8))
        #expect(rules.map(\.name) == ["locks", "newer"])
        #expect(rules[1].rule == nil)
    }

    /// A grant that names no agents (any of them, as the web and core read its terms) is read, and so are the fields a
    /// newer node adds that this version doesn't know (beside a grant's terms and in them); a grant naming its harness says
    /// the tool its hand-offs run on (batch 45). Permissions reads the grants all at once, so one the app couldn't read took
    /// the whole list with it.
    @Test func aGrantNamingNoAgentsAndANewerNodesFieldsAreRead() throws {
        let grants = try JSONDecoder().decode([HandoffGrantView].self, from: Data(#"[{"from":{"id":"n_a","name":"keep"},"to":{"id":"n_b","name":"ultra"},"terms":{"tools":[],"budgetUsdPerDay":0.5,"window":"nightly"},"mesh":{"hops":2},"via":null,"at":1,"by":{"id":"n_a","name":"keep"}},{"from":{"id":"n_a","name":"keep"},"to":{"id":"n_c","name":"mini"},"terms":{"agents":["builder"],"harness":"codex"},"at":2}]"#.utf8))
        #expect(grants.map { Permissions.terms($0) } == ["To any of its agents · up to $0.50 a day", "To builder · on Codex"])
    }
}
