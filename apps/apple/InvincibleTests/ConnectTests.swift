import CryptoKit
import Foundation
import Testing
@testable import Invincible

/// Easy Connect as `packages/core/src/connect.ts` makes it, checked against what core itself made (the vectors'
/// `connect`): a sign-in's start and finish signed over core's bytes by this device's key, and every link read as core
/// reads it.
struct ConnectTests {
    let vectors = Vectors.shared
    var connect: Vectors.ConnectCases { vectors.connect }

    private func key() throws -> P256.Signing.PrivateKey {
        try P256.Signing.PrivateKey(rawRepresentation: #require(Data(hex: vectors.identity.scalarHex)))
    }

    @Test func theDomainsProvidersAndWhatWaitsForApprovalAreCores() {
        #expect(Connect.startDomain == connect.constants.startDomain)
        #expect(Connect.finishDomain == connect.constants.finishDomain)
        #expect(SsoProvider.allCases.map(\.rawValue) == connect.constants.providers)
        #expect(Connect.approvalScopes == connect.constants.approvalScopes)
        #expect(Connect.txTtlMs == connect.constants.txTtlMs)
        #expect(Connect.ticketTtlMs == connect.constants.ticketTtlMs)
    }

    @Test func theStartIsSignedOverCoresBytesByteForByte() throws {
        let key = try key()
        #expect(connect.ssoStart.count == 4)
        #expect(connect.ssoStart.contains { $0.fields.returnTo == Connect.returnTo })
        for start in connect.ssoStart {
            let f = start.fields
            let fields = Connect.StartFields(provider: try #require(SsoProvider(rawValue: f.provider)), device: f.device, name: f.name, returnTo: f.returnTo, loopbackPort: f.loopbackPort, clientCommitment: f.clientCommitment, challenge: f.challenge, ts: f.ts)
            let input = Connect.startSigningInput(fields)
            #expect(input == Data(start.signingInput.utf8), "\(f.provider) \(f.returnTo)")
            // Core's signature holds over these bytes, under this device's key, and over no others (a moment later's).
            let theirs = try P256.Signing.ECDSASignature(rawRepresentation: #require(Data(base64URLEncoded: start.signature)))
            #expect(key.publicKey.isValidSignature(theirs, for: input))
            let later = Connect.StartFields(provider: fields.provider, device: fields.device, name: fields.name, returnTo: fields.returnTo, loopbackPort: fields.loopbackPort, clientCommitment: fields.clientCommitment, challenge: fields.challenge, ts: fields.ts + 1)
            #expect(!key.publicKey.isValidSignature(theirs, for: Connect.startSigningInput(later)))
            // This device's own (ECDSA is randomized here): 64 raw bytes that hold over core's bytes.
            let ours = try FakeSigner(key: key).sign(input)
            #expect(ours.count == 64)
            #expect(key.publicKey.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: ours), for: Data(start.signingInput.utf8)))
            #expect(f.device == DeviceID.client(publicKey: key.publicKey.x963Representation))
        }
    }

    @Test func theStartCommitsToTheVerifierTheFinishShows() throws {
        let verifier = try #require(connect.ssoFinish.first?.clientVerifier)
        #expect(Connect.sha256(verifier) == connect.ssoStart[0].fields.clientCommitment)
        // A fresh verifier: 32 random bytes, in base64url, never the same twice.
        let fresh = Connect.verifier()
        #expect(Data(base64URLEncoded: fresh)?.count == 32)
        #expect(Connect.verifier() != fresh)
    }

    @Test func theFinishIsSignedOverCoresBytesForTheNodeTheStartProvedAndNoOther() throws {
        let key = try key()
        #expect(connect.ssoFinish.count == 2)
        #expect(Set(connect.ssoFinish.map(\.node)).count == 2)
        for finish in connect.ssoFinish {
            #expect(Connect.sha256(finish.ticket) == finish.ticketHash)
            let input = Connect.finishSigningInput(tx: finish.tx, ticketHash: finish.ticketHash, device: finish.device, node: finish.node, challenge: finish.challenge, ts: finish.ts)
            #expect(input == Data(finish.signingInput.utf8))
            let theirs = try P256.Signing.ECDSASignature(rawRepresentation: #require(Data(base64URLEncoded: finish.signature)))
            #expect(key.publicKey.isValidSignature(theirs, for: input))
            // The same finish for the other node is other bytes: that node refuses it.
            let other = try #require(connect.ssoFinish.first { $0.node != finish.node }?.node)
            #expect(!key.publicKey.isValidSignature(theirs, for: Connect.finishSigningInput(tx: finish.tx, ticketHash: finish.ticketHash, device: finish.device, node: other, challenge: finish.challenge, ts: finish.ts)))
        }
    }

    /// What `ConnectLink.parse` gave, as core's vectors write it.
    private func written(_ link: ConnectLink?) -> Vectors.ConnectCases.Link.Parsed? {
        switch link {
        case nil: nil
        case .invite(let invite, let origin)?: .init(kind: "invite", invite: invite, origin: origin)
        case .connect(let origin, let provider)?: .init(kind: "connect", origin: origin, provider: provider?.rawValue)
        case .ssoCallback(let tx, let ticket, let error, let origin)?: .init(kind: "sso-callback", origin: origin, tx: tx, ticket: ticket, error: error?.rawValue)
        }
    }

    @Test func everyLinkIsReadAsCoreReadsItAndWhatCoreRefusesIsRefused() {
        #expect(connect.links.count >= 70)
        // Among them: plain http to anything but loopback, and an emulator's alias for its host (10.0.2.2), refused.
        #expect(connect.links.contains { $0.raw.hasPrefix("http://10.0.2.2") && $0.parsed == nil })
        #expect(connect.links.contains { $0.raw.hasPrefix("http://keep.example.test") && $0.parsed == nil })
        for link in connect.links {
            #expect(written(ConnectLink.parse(link.raw)) == link.parsed, "\(link.raw.prefix(90))")
        }
    }

    @Test func aStrictOriginIsHttpsOrLoopbackAndNothingAfterItsPort() {
        #expect(ConnectLink.strictOrigin("https://keep.example.test") == "https://keep.example.test")
        #expect(ConnectLink.strictOrigin("http://127.0.0.1:7777/") == "http://127.0.0.1:7777")
        #expect(ConnectLink.strictOrigin("http://192.0.2.10") == nil)
        #expect(ConnectLink.strictOrigin("http://10.0.2.2:8443") == nil)
        #expect(ConnectLink.strictOrigin("https://keep.example.test/path") == nil)
        #expect(ConnectLink.strictOrigin("https://user@keep.example.test") == nil)
        // A host core would first rewrite is refused here, never read otherwise (the parser's strict part).
        #expect(ConnectLink.strictOrigin("http://127.1:7777") == nil)
        #expect(ConnectLink.strictOrigin("https://käse.example.test") == nil)
        #expect(ConnectLink.strictOrigin("https://[0:0:0:0:0:0:0:1]") == nil)
    }

    @Test func anAddressInWordsIsItsHostInFullAndItsPort() throws {
        #expect(Connect.place(try #require(URL(string: "https://keep.example.test"))) == "keep.example.test")
        #expect(Connect.place(try #require(URL(string: "http://127.0.0.1:7778"))) == "127.0.0.1:7778")
        #expect(Connect.place(try #require(URL(string: "https://[::1]:8443"))) == "[::1]:8443")
        let long = "keep.a-very-long-name-someone-chose-to-look-like-yours.example.test"
        #expect(Connect.place(try #require(URL(string: "https://\(long)"))) == long)
    }

    @Test func aDeviceNameIsHeldToCoresRule() {
        #expect(Connect.deviceName("  Ada's iPhone  ") == "Ada's iPhone")
        // No control characters, line separators or bidirectional overrides.
        #expect(Connect.deviceName("Ada\u{202E}enohPi\n") == "AdaenohPi")
        // At most 64 UTF-16 units, never half a character.
        let long = Connect.deviceName(String(repeating: "😀", count: 40))
        #expect(long.utf16.count == 64 && long.unicodeScalars.count == 32)
        #expect(Connect.deviceName("\u{0007}") == "")
    }
}

/// What the Join screen's one field holds, and what a link handed to it (pasted, scanned, opened) puts there.
@MainActor struct JoinTargetTests {
    let pairing = Vectors.shared.pairing

    @Test func theFieldHoldsAnInviteANodeToSignInToOrNothing() throws {
        let keep = try #require(URL(string: "https://keep.example.test"))
        #expect(PairingModel.target("") == nil)
        #expect(PairingModel.target("  ") == nil)
        // An invite as pairing reads it: its link's address, or a bare one's own endpoint.
        #expect(PairingModel.target(pairing.url) == .invite(origin: Joining.origin(for: pairing.url, invite: pairing.invite)))
        #expect(PairingModel.target(pairing.token) == .invite(origin: Joining.origin(for: pairing.token, invite: pairing.invite)))
        // A node's address, as a Quick Connect link gives it, a link to it, or typed alone.
        #expect(PairingModel.target("invincible://connect?origin=https%3A%2F%2Fkeep.example.test&provider=github") == .node(origin: keep, provider: .github))
        #expect(PairingModel.target("https://keep.example.test/") == .node(origin: keep, provider: nil))
        #expect(PairingModel.target("keep.example.test") == .node(origin: keep, provider: nil))
        #expect(PairingModel.target("http://localhost:7777") == .node(origin: try #require(URL(string: "http://127.0.0.1:7777")), provider: nil))
        // Never plain http to another machine, an emulator's alias, a path, or words.
        #expect(PairingModel.target("http://192.0.2.10:7777") == nil)
        #expect(PairingModel.target("http://10.0.2.2:8443") == nil)
        #expect(PairingModel.target("https://keep.example.test/evil") == nil)
        #expect(PairingModel.target("my node") == nil)
        #expect(PairingModel.target("invincible://sso-callback?tx=AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcY&error=expired") == nil)
    }

    @Test func aLinkHandedOverIsPutInTheFieldAsCoreReadsIt() throws {
        let model = PairingModel()
        // An invite at the app's own scheme, which pairing's reader doesn't read, becomes its link at the node it names.
        model.take("invincible://pair?invite=\(pairing.token)&origin=https%3A%2F%2Fkeep.example.test")
        #expect(model.link == "https://keep.example.test/#pair=\(pairing.token)")
        #expect(try Invite.decode(model.link) == pairing.invite)
        #expect(model.target == .invite(origin: URL(string: "https://keep.example.test")))
        // A Quick Connect link becomes its node's address, the provider it chose offered first.
        model.take("invincible://connect?origin=https%3A%2F%2Fkeep.example.test&provider=cloudflare")
        #expect(model.link == "https://keep.example.test")
        #expect(model.chosen == .cloudflare)
        // Anything else as it came, for pairing to say what it is.
        model.take("not a link")
        #expect(model.link == "not a link")
        // Scanned, only an invite or a node's address is taken; an app's callback never is.
        #expect(ConnectLink.parse(pairing.url)?.joins == true)
        #expect(ConnectLink.parse("https://keep.example.test")?.joins == true)
        #expect(ConnectLink.parse("invincible://sso-callback?tx=AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcY&error=expired")?.joins == false)
        #expect(ConnectLink.parse("https://example.test/menu") == nil)
    }

    // L1 of Easy Connect's review (29 November 2026): a link opened in the app or a code scanned put its node in the field,
    // and this device asked that address how to join 0.4 s later, before you did anything. It asks only once you tap.
    @Test func aLinkOpenedOrScannedAsksItsNodeNothingUntilYouTap() async throws {
        let model = PairingModel()
        model.take("invincible://connect?origin=https%3A%2F%2Fkeep.example.test&provider=github")
        model.look()
        #expect(model.looking == nil)
        try await Task.sleep(for: .milliseconds(600))
        #expect(model.offer == nil && model.looking == nil)
        #expect(model.waitsForYou)

        // You go on (Continue): then it is asked. (Here, a port on this machine nothing answers at.)
        let nowhere = try #require(URL(string: "http://127.0.0.1:9"))
        model.take("invincible://connect?origin=http%3A%2F%2F127.0.0.1%3A9")
        model.look()
        #expect(model.looking == nil && model.waitsForYou)
        model.lookUp()
        #expect(model.looking == nowhere && !model.waitsForYou)
        // Changed in the field, it is yours: asked as a typed address is.
        let typed = PairingModel()
        typed.take("invincible://connect?origin=https%3A%2F%2Fkeep.example.test")
        typed.link = "http://127.0.0.1:9"
        typed.look()
        #expect(typed.looking == nowhere)
        // A paste is asked at once, as before.
        let pasted = PairingModel()
        pasted.paste("http://127.0.0.1:9")
        pasted.look()
        #expect(pasted.looking == nowhere && !pasted.waitsForYou)
        // An invite is its own way in, whoever handed it: nothing waits, nothing is asked.
        let invited = PairingModel()
        invited.take(pairing.url)
        #expect(!invited.waitsForYou)
    }

    @Test func noSignInIsOfferedForAnInviteNorBeforeTheNodeSaid() {
        let model = PairingModel()
        model.take(pairing.url)
        #expect(model.offered.isEmpty)
        model.take("https://keep.example.test")
        #expect(model.offered.isEmpty)
    }
}
