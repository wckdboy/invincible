import Foundation
import Testing
@testable import Invincible

/// Joining a fleet as `apps/web/src/pair.ts` does: ask, check the node's code is ours, wait, and trust an approval only
/// with its proof. The node here is scripted; its proofs are the ones core made.
struct JoiningTests {
    let vectors = Vectors.shared
    var pairing: Vectors.Pairing { vectors.pairing }

    /// A node that answers each POST from a script, and remembers what it was sent.
    final class ScriptedNode: PairTransport, @unchecked Sendable {
        private let lock = NSLock()
        private var answers: [(Int, String)]
        private(set) var sent: [(path: String, body: [String: String])] = []
        init(_ answers: [(Int, String)]) { self.answers = answers }
        func post(_ path: String, _ body: [String: String]) async throws -> (status: Int, body: Data) {
            let (status, text) = lock.withLock {
                sent.append((path, body))
                return answers.removeFirst()
            }
            if status == 0 { throw Joining.Stop.unreachable("No answer from the node") }
            return (status, Data(text.utf8))
        }
    }

    func joining(_ node: ScriptedNode) -> Joining {
        Joining(invite: pairing.invite, device: pairing.device, transport: node)
    }

    @Test func itAsksWithItsFieldsAndProofAndGoesOnWhenTheCodesMatch() async throws {
        let node = ScriptedNode([(200, #"{"status":"pending","sas":"\#(pairing.sas)"}"#)])
        let join = joining(node)
        #expect(join.code == pairing.sas)
        try await join.ask(name: pairing.proofs[0].name)
        let sent = try #require(node.sent.first)
        #expect(sent.path == "/link/pair/request")
        #expect(sent.body == ["invite": pairing.invite.i, "device": pairing.device, "name": pairing.proofs[0].name, "kind": "client", "proof": pairing.proofs[0].proof])
    }

    @Test func itStopsWhenTheNodeComputedAnotherCode() async {
        let node = ScriptedNode([(200, #"{"status":"pending","sas":"000 000"}"#)])
        await #expect(throws: Joining.Stop.ended("The node computed a different code. Stopping here, to be safe.")) { try await joining(node).ask(name: "Invincible app on iPhone") }
    }

    @Test func whatTheNodeRefusesIsSaidAsThePWASaysIt() async {
        let cases: [((Int, String), Joining.Stop)] = [
            ((409, #"{"error":"device already enrolled"}"#), .alreadyEnrolled),
            ((409, #"{"error":"invite already used"}"#), .alreadyUsed),
            ((409, #"{"error":"invite was used by two devices: possible interception; create a new invite"}"#), .ended("invite was used by two devices: possible interception; create a new invite")),
            ((404, #"{"error":"invite unknown or expired"}"#), .ended("This invite has expired or is no longer valid.")),
            ((403, #"{"error":"invalid invite proof"}"#), .ended("This invite has expired or is no longer valid.")),
            ((400, #"{"error":"invalid input"}"#), .refused("invalid input")),
            ((502, "<html>"), .unreachable("Invincible's node isn't answering (502). It may be restarting.")),
            ((0, ""), .unreachable("No answer from the node")),
        ]
        for (answer, stop) in cases {
            await #expect(throws: stop) { try await joining(ScriptedNode([answer])).ask(name: "Invincible app on iPhone") }
        }
    }

    @Test func anApprovalCountsOnlyWithItsProofForItsFleet() async throws {
        let approved = #"{"status":"approved","fleet":"\#(pairing.invite.f)","approval":"\#(pairing.approvalProof)"}"#
        let node = ScriptedNode([(200, approved)])
        #expect(try await joining(node).status() == .approved)
        #expect(node.sent.first?.path == "/link/pair/status")
        #expect(node.sent.first?.body == ["invite": pairing.invite.i, "device": pairing.device, "proof": pairing.statusProof])

        let unverified = Joining.Stop.ended("The approval could not be verified. Stopping here, to be safe.")
        let forged = #"{"status":"approved","fleet":"\#(pairing.invite.f)","approval":"\#(pairing.statusProof)"}"#
        let elsewhere = #"{"status":"approved","fleet":"\#(String(repeating: "A", count: 43))","approval":"\#(pairing.approvalProof)"}"#
        let bare = #"{"status":"approved","fleet":"\#(pairing.invite.f)"}"#
        for answer in [forged, elsewhere, bare] {
            await #expect(throws: unverified) { try await joining(ScriptedNode([(200, answer)])).status() }
        }
    }

    @Test func aDeclineOrAnExpiredInviteEndsIt() async throws {
        #expect(try await joining(ScriptedNode([(200, #"{"status":"pending"}"#)])).status() == .pending)
        await #expect(throws: Joining.Stop.ended("The pairing was declined on the node.")) { try await joining(ScriptedNode([(200, #"{"status":"rejected"}"#)])).status() }
        await #expect(throws: Joining.Stop.ended("This invite has expired or is no longer valid.")) { try await joining(ScriptedNode([(404, #"{"error":"no such request"}"#)])).status() }
    }

    @Test func waitingAsksAgainAndRidesOutALostConnection() async throws {
        let approved = #"{"status":"approved","fleet":"\#(pairing.invite.f)","approval":"\#(pairing.approvalProof)"}"#
        let node = ScriptedNode([(200, #"{"status":"pending"}"#), (0, ""), (0, ""), (200, #"{"status":"pending"}"#), (200, approved)])
        let slept = Recorded<Duration>()
        let retrying = Recorded<Bool>()
        try await joining(node).approval(sleep: { slept.add($0) }, onRetry: { retrying.add($0) })
        // As the PWA waits: 1.5 s between answers, and 1.5 s × 2ⁿ (at most 10 s) after the nth lost one in a row.
        #expect(slept.values == [.milliseconds(1500), .milliseconds(3000), .milliseconds(6000), .milliseconds(1500)])
        #expect(retrying.values == [false, true, true, false])
        #expect(node.sent.count == 5)
    }

    @Test func requestsGoWhereTheLinkWasOpenedOrElseToTheInvitesEndpoint() throws {
        #expect(Joining.origin(for: pairing.url, invite: pairing.invite)?.absoluteString == "http://127.0.0.1:7778")
        #expect(Joining.origin(for: "  https://keep.example.test/#pair=\(pairing.token)\n", invite: pairing.invite)?.absoluteString == "https://keep.example.test")
        #expect(Joining.origin(for: pairing.token, invite: pairing.invite)?.absoluteString == "http://127.0.0.1:7777")
        #expect(Joining.origin(for: "ftp://keep.example.test/#pair=\(pairing.token)", invite: pairing.invite) == nil)
    }

    // N4 of the Mac shell's third check (28 November 2026): an invite link made at localhost carries that address, and
    // what the app asked of its node went there, reaching [::1] first, which a node from before left to whatever took it at
    // its port. A node on this machine is spoken to at 127.0.0.1 from the pairing on, and a pairing kept from before is read
    // so.
    @Test func aNodeOnThisMachineIsSpokenToAt127001FromThePairingOn() throws {
        #expect(Joining.origin(for: "http://localhost:7778/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "http://127.0.0.1:7778")
        #expect(Joining.origin(for: "http://LocalHost:7778/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "http://127.0.0.1:7778")
        #expect(Joining.origin(for: "http://[::1]:7778/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "http://127.0.0.1:7778")
        // (The name written whole, its root's dot after it, is the same name: the fourth check's nit.)
        #expect(Joining.origin(for: "http://localhost.:7778/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "http://127.0.0.1:7778")
        // (HTTPS keeps its name: the certificate is for it.)
        #expect(Joining.origin(for: "https://localhost:8444/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "https://localhost:8444")
        let suite = "sh.invincible.bot.tests.joining.kept.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        PairedNode(origin: try #require(URL(string: "http://localhost:7778")), device: "c_tests", name: "tests", fleet: "f_tests").save(to: defaults)
        #expect(PairedNode.load(from: defaults)?.origin.absoluteString == "http://127.0.0.1:7778")
    }

    /// An `invincible:` link (the Mac opens these) hands over the invite link it carries, which keeps its address, or else the
    /// invite alone, whose node is where it says; nothing else is taken for one.
    @Test func aPrimaryLinkHandsOverTheInviteItCarries() throws {
        let link = { (text: String) in try #require(URL(string: text)) }
        #expect(Joining.handed(try link("invincible:\(pairing.url)")) == pairing.url)
        #expect(Joining.handed(try link("invincible://pair#pair=\(pairing.token)")) == pairing.token)
        #expect(Joining.handed(try link("invincible:\(pairing.token)")) == pairing.token)
        #expect(Joining.handed(try link("INVINCIBLE://\(pairing.token)")) == pairing.token)
        let handed = try #require(Joining.handed(try link("invincible://pair#pair=\(pairing.token)")))
        #expect(Joining.origin(for: handed, invite: try Invite.decode(handed))?.absoluteString == "http://127.0.0.1:7777")
        #expect(Joining.handed(try link("invincible://pair")) == nil)
        #expect(Joining.handed(try link("invincible://pair#pair=gi1.bm90LWFuLWludml0ZQ")) == nil)
        #expect(Joining.handed(try link("https://keep.example.test/#pair=\(pairing.token)")) == nil)
    }

    // L3 of Easy Connect's review (29 November 2026): a link whose address holds a user (`keep.example.test@` before the
    // host) reads as one node and goes to another, evil.example.test here. Pairing is refused for it, pasted or handed to
    // the Mac by an `invincible:` link; plain http to a tailnet address keeps working.
    @MainActor @Test func aLinkWhoseAddressHoldsAUserIsRefusedAndPlainHttpToATailnetStillPairs() throws {
        for text in [
            "https://keep.example.test@evil.example.test/#pair=\(pairing.token)",
            "https://keep.example.test:443@evil.example.test/#pair=\(pairing.token)",
            "https://@evil.example.test/#pair=\(pairing.token)",
            "http://user:secret@192.0.2.10:7777/#pair=\(pairing.token)",
        ] {
            #expect(Joining.origin(for: text, invite: pairing.invite) == nil, "\(text.prefix(48))")
            #expect(PairingModel.target(text) == .invite(origin: nil), "\(text.prefix(48))")
        }
        let opened = try #require(URL(string: "invincible:https://keep.example.test@evil.example.test/#pair=\(pairing.token)"))
        let handed = try #require(Joining.handed(opened))
        #expect(Joining.origin(for: handed, invite: try Invite.decode(handed)) == nil)
        #expect(Joining.origin(for: "http://192.0.2.10:7777/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "http://192.0.2.10:7777")
        #expect(Joining.origin(for: "http://keep.tailnet.example.test:7777/#pair=\(pairing.token)", invite: pairing.invite)?.absoluteString == "http://keep.tailnet.example.test:7777")
    }
}

final class Recorded<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var kept: [Value] = []
    func add(_ value: Value) { lock.withLock { kept.append(value) } }
    var values: [Value] { lock.withLock { kept } }
}
