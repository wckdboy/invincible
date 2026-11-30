import CryptoKit
import Foundation
import Testing
@testable import Invincible

/// Signing in (Easy Connect) as the web app does it, against a node that answers as packages/node's sso.ts answers: what
/// this device sends is signed over core's bytes, and nothing of the node's answers is taken without its proof.
struct SignInTests {
    let vectors = Vectors.shared

    /// A node's answers, scripted, and what was sent to it.
    final class Node: ConnectTransport, @unchecked Sendable {
        /// The address this device asked (the field's, or a link's).
        var origin = URL(string: "https://keep.example.test")!
        var answers: [String: (Int, String)] = [:]
        private(set) var sent: [(method: String, path: String, body: Data?)] = []
        private let lock = NSLock()

        func send(_ method: String, _ path: String, body: Data?, timeout: TimeInterval) async throws -> (status: Int, body: Data) {
            lock.withLock { sent.append((method, path, body)) }
            guard let (status, text) = answers[path] else { throw SignIn.Stop.unreachable("Can't reach the node.") }
            return (status, Data(text.utf8))
        }
    }

    private var proof: Vectors.NodeProofCase { vectors.nodeProofs[0] }

    private func signIn(_ node: Node) throws -> (SignIn, P256.Signing.PrivateKey) {
        let key = try P256.Signing.PrivateKey(rawRepresentation: #require(Data(hex: vectors.identity.scalarHex)))
        let challenge = proof.challenge
        return (SignIn(signer: FakeSigner(key: key), transport: node, challenge: { challenge }, now: { Date(timeIntervalSince1970: 1_797_206_400) }), key)
    }

    private let tx = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcY"
    private let ticket = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"

    /// A provider's own sign-in page, returning to `back` (the node's callback at the address asked, unless a test says).
    private static func page(_ provider: String = "github", back: String = "https://keep.example.test") -> String {
        let callback = "\(back)/connect/sso/callback/\(provider)".addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        return provider == "google" ? "https://accounts.google.com/o/oauth2/v2/auth?state=x&redirect_uri=\(callback)" : "https://github.com/login/oauth/authorize?state=x&redirect_uri=\(callback)"
    }

    private func started(_ node: Node, by proven: String? = nil, proof said: String? = nil, at authorize: String = SignInTests.page()) {
        node.answers["/connect/sso/start"] = (200, #"{"tx":"\#(tx)","authorizeUrl":"\#(authorize)","expiresAt":1797206700000,"node":"\#(proven ?? proof.node)","proof":"\#(said ?? proof.proof)"}"#)
    }

    /// The node's answer to an app's sign-in, from the node at `origin` (nil: one that doesn't say).
    private func callback(ticket given: String? = nil, error: String? = nil, origin: String? = "https://keep.example.test") throws -> URL {
        let said = given.map { "&ticket=\($0)" } ?? error.map { "&error=\($0)" } ?? ""
        let at = origin.map { "&origin=\($0.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")" } ?? ""
        return try #require(URL(string: "invincible://sso-callback?tx=\(tx)\(said)\(at)"))
    }

    private let enrolled = { (device: String, node: String, proof: String) in
        #"{"enrolled":true,"device":"\#(device)","name":"iPhone","scopes":["chat"],"awaiting":null,"fleet":"f","fleetName":null,"node":"\#(node)","nodeName":"keep","primaryName":"Invincible","proof":"\#(proof)"}"#
    }

    private func json(_ data: Data?) throws -> [String: JSONValue] {
        guard case .object(let object) = try JSONDecoder().decode(JSONValue.self, from: #require(data)) else { throw CancellationError() }
        return object
    }

    @Test func whatANodeOffersIsReadAsTheWebReadsItAndNothingSaidIsInvitesAlone() async {
        let node = Node()
        node.answers["/connect/methods"] = (200, #"{"v":1,"pair":true,"google":false,"cloudflare":true,"github":true,"cloudflareHint":false}"#)
        #expect(await SignIn.methods(node)?.offered == [.cloudflare, .github])
        node.answers["/connect/methods"] = (200, #"{"v":1,"google":"yes","github":1}"#)
        #expect(await SignIn.methods(node)?.offered == [])
        // An older node answers, saying nothing of sign-in: invites alone. One that doesn't answer at all: nothing known.
        node.answers["/connect/methods"] = (404, "not found")
        #expect(await SignIn.methods(node)?.offered == [])
        #expect(await SignIn.methods(Node()) == nil)
    }

    @Test func theStartIsSignedByThisDeviceCommittedToItsVerifierAndTakenOnlyWithTheNodesProof() async throws {
        let node = Node()
        started(node)
        let (signIn, key) = try signIn(node)
        let start = try await signIn.start(.github, name: "Ada's iPhone")
        #expect(start.tx == tx && start.node == proof.node && start.provider == .github)
        #expect(start.authorize.host() == "github.com")
        let sent = try json(node.sent.last?.body)
        #expect(node.sent.last?.path == "/connect/sso/start" && node.sent.last?.method == "POST")
        #expect(sent["provider"] == .string("github") && sent["returnTo"] == .string("native") && sent["name"] == .string("Ada's iPhone"))
        #expect(sent["device"] == .string(DeviceID.client(publicKey: key.publicKey.x963Representation)))
        #expect(sent["challenge"] == .string(proof.challenge) && sent["ts"] == .number(1_797_206_400_000))
        // Committed to the verifier it keeps, which isn't sent until the finish.
        #expect(sent["clientCommitment"] == .string(Connect.sha256(start.verifier)))
        #expect(!String(decoding: try #require(node.sent.last?.body), as: UTF8.self).contains(start.verifier))
        // Signed over core's bytes for exactly these fields.
        let fields = Connect.StartFields(provider: .github, device: signIn.signer.device, name: "Ada's iPhone", returnTo: "native", clientCommitment: Connect.sha256(start.verifier), challenge: proof.challenge, ts: 1_797_206_400_000)
        guard case .string(let sig) = sent["sig"] else { Issue.record("no signature"); return }
        #expect(key.publicKey.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: #require(Data(base64URLEncoded: sig))), for: Connect.startSigningInput(fields)))
    }

    @Test func aStartWhoseNodeDoesntProveItselfIsRefused() async throws {
        for (node, said) in [(proof.anotherNode, proof.proof), (proof.node, String(proof.proof.reversed())), ("n_short", proof.proof)] {
            let transport = Node()
            started(transport, by: node, proof: said)
            do {
                _ = try await signIn(transport).0.start(.google, name: "iPhone")
                Issue.record("a start whose node didn't prove itself was taken (\(node))")
            } catch SignIn.Stop.unproven {}
        }
    }

    @Test func theFinishShowsTheVerifierIsSignedForTheNodeTheStartProvedAndThatNodeProvesItselfAgain() async throws {
        let node = Node()
        started(node)
        let (signIn, key) = try signIn(node)
        let start = try await signIn.start(.github, name: "iPhone")
        node.answers["/connect/sso/finish"] = (200, #"{"enrolled":true,"device":"\#(signIn.signer.device)","name":"iPhone","scopes":["mind:read","chat"],"awaiting":{"scopes":["fleet:admin","vault:write","brain:write"],"code":"482 913","expiresAt":1797292800000},"fleet":"KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio","fleetName":"homelab","node":"\#(proof.node)","nodeName":"keep","primaryName":"Invincible","proof":"\#(proof.proof)"}"#)
        let finished = try await signIn.finish(start, callback: callback(ticket: ticket))
        #expect(finished.awaiting == SignIn.Awaiting(scopes: ["fleet:admin", "vault:write", "brain:write"], code: "482 913", expiresAt: 1_797_292_800_000))
        #expect(finished.nodeName == "keep" && finished.fleetName == "homelab" && finished.scopes == ["mind:read", "chat"])
        let sent = try json(node.sent.last?.body)
        #expect(node.sent.last?.path == "/connect/sso/finish")
        #expect(sent["tx"] == .string(tx) && sent["ticket"] == .string(ticket) && sent["clientVerifier"] == .string(start.verifier))
        guard case .string(let sig) = sent["sig"] else { Issue.record("no signature"); return }
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: #require(Data(base64URLEncoded: sig)))
        let input = Connect.finishSigningInput(tx: tx, ticketHash: Connect.sha256(ticket), device: signIn.signer.device, node: proof.node, challenge: proof.challenge, ts: 1_797_206_400_000)
        #expect(key.publicKey.isValidSignature(signature, for: input))
        #expect(!key.publicKey.isValidSignature(signature, for: Connect.finishSigningInput(tx: tx, ticketHash: Connect.sha256(ticket), device: signIn.signer.device, node: proof.anotherNode, challenge: proof.challenge, ts: 1_797_206_400_000)))

        // Another node finishing, or the same node's proof failing: nothing of its answer is taken.
        for (named, said) in [(proof.anotherNode, proof.proof), (proof.node, String(proof.proof.reversed()))] {
            node.answers["/connect/sso/finish"] = (200, #"{"enrolled":true,"device":"\#(signIn.signer.device)","name":"iPhone","scopes":["chat"],"awaiting":null,"fleet":"f","fleetName":null,"node":"\#(named)","nodeName":"keep","primaryName":"Invincible","proof":"\#(said)"}"#)
            do {
                _ = try await signIn.finish(start, callback: callback(ticket: ticket))
                Issue.record("an unproven finish was taken")
            } catch SignIn.Stop.unproven {}
        }
    }

    @Test func aCallbackForAnotherSignInOrWithItsProvidersNoIsNeverSentOn() async throws {
        let node = Node()
        started(node, at: Self.page("google"))
        let (signIn, _) = try signIn(node)
        let start = try await signIn.start(.google, name: "iPhone")
        let sent = node.sent.count
        let other = "BAIDBAUGBwgJCgsMDQ4PEBESExQVFhcY"
        await #expect(throws: SignIn.Stop.refused("The sign-in came back for another sign-in than this one. Start again.")) {
            _ = try await signIn.finish(start, callback: URL(string: "invincible://sso-callback?tx=\(other)&ticket=\(ticket)&origin=https%3A%2F%2Fkeep.example.test")!)
        }
        await #expect(throws: SignIn.Stop.callback(.accessDenied)) {
            _ = try await signIn.finish(start, callback: callback(error: "access_denied"))
        }
        await #expect(throws: SignIn.Stop.self) {
            _ = try await signIn.finish(start, callback: URL(string: "invincible://sso-callback?tx=\(tx)&ticket=\(ticket)&error=expired")!)
        }
        #expect(node.sent.count == sent)
    }

    // H1 of Easy Connect's review (29 November 2026): a relay at an address of its own, forwarding everything to your
    // node, passes every proof the node gives (it is the node answering), and the device would be enrolled in your fleet
    // at the relay's address. The node's answer names its own address, which the relay can't rewrite (your browser had it
    // from the node itself): the sign-in is taken only where that is the address this device asked.
    @Test func aSignInIsFinishedOnlyWhereItCameBackFromTheAddressThisDeviceAsked() async throws {
        let node = Node()
        started(node)
        let (signIn, _) = try signIn(node)
        let start = try await signIn.start(.github, name: "iPhone")
        node.answers["/connect/sso/finish"] = (200, enrolled(signIn.signer.device, proof.node, proof.proof))
        let sent = node.sent.count

        // From another address than the one asked: refused in plain words, naming the address asked and never the one the
        // answer named (whoever answers there picks it, and could name a lookalike: the re-check of 30 November 2026, L-a),
        // and nothing is sent on.
        node.origin = URL(string: "https://keep-example.test")!
        do {
            _ = try await signIn.finish(start, callback: callback(ticket: ticket))
            Issue.record("a sign-in that came back from another address was finished")
        } catch let stop as SignIn.Stop {
            let words = stop.errorDescription ?? ""
            #expect(words.contains("keep-example.test") && !words.contains("keep.example.test"), "\(words)")
        }
        // One that doesn't say where it came from is refused too: no node of this app's era sends one so (no downgrade).
        node.origin = URL(string: "https://keep.example.test")!
        do {
            _ = try await signIn.finish(start, callback: callback(ticket: ticket, origin: nil))
            Issue.record("a sign-in that didn't say which address it came from was finished")
        } catch let stop as SignIn.Stop {
            #expect(stop.errorDescription?.contains("didn't say which address") == true, "\(stop)")
        }
        #expect(node.sent.count == sent)

        // The same address, however it is written: case, a default port, a final dot; a node on this machine at 127.0.0.1.
        for (asked, said) in [
            ("https://keep.example.test", "https://keep.example.test"),
            ("https://keep.example.test", "HTTPS://Keep.Example.Test:443/"),
            ("https://keep.example.test", "https://keep.example.test."),
            ("https://keep.example.test.", "https://keep.example.test"),
            ("https://keep.example.test:8443", "https://keep.example.test:08443"),
            ("http://127.0.0.1:7777", "http://localhost:7777"),
        ] {
            node.origin = try #require(URL(string: asked))
            let finished = try await signIn.finish(start, callback: callback(ticket: ticket, origin: said))
            #expect(finished.node == proof.node, "\(asked) \(said)")
        }
        // Another port, scheme or name is another address.
        for (asked, said) in [
            ("https://keep.example.test", "https://keep.example.test:8443"),
            ("http://127.0.0.1:7777", "http://127.0.0.1:7778"),
            ("http://127.0.0.1:7777", "https://127.0.0.1:7777"),
            ("https://keep.example.test", "https://evil.keep.example.test"),
        ] {
            node.origin = try #require(URL(string: asked))
            await #expect(throws: SignIn.Stop.self, "\(asked) \(said)") {
                _ = try await signIn.finish(start, callback: callback(ticket: ticket, origin: said))
            }
        }
    }

    // A sign-in's page over plain http only to this machine (a node under test); anywhere else, https.
    @Test func aSignInsPageIsHttpsOrOnThisMachine() async throws {
        for (authorize, taken) in [
            ("https://github.example.test/login/oauth/authorize?state=x", true),
            ("http://127.0.0.1:8787/login/oauth/authorize?state=x", true),
            ("http://localhost:8787/login/oauth/authorize?state=x", true),
            ("http://[::1]:8787/login/oauth/authorize?state=x", true),
            ("http://github.example.test/login/oauth/authorize?state=x", false),
            ("http://192.0.2.10:8787/login/oauth/authorize?state=x", false),
            ("http://127.0.0.1.example.test/login/oauth/authorize?state=x", false),
            ("javascript:alert(1)", false),
        ] {
            #expect(SignIn.mayOpen(try #require(URL(string: authorize))) == taken, "\(authorize)")
        }
        // And a start naming one that isn't is refused.
        let node = Node()
        started(node, at: "javascript:alert(1)")
        await #expect(throws: SignIn.Stop.self) { _ = try await signIn(node).0.start(.github, name: "iPhone") }
    }

    // L-b of the re-check of 30 November 2026: the page you'd sign in on, checked right after the start, before you sign in
    // anywhere (core's signInPageProblem). Google's and GitHub's on their own host, returning to the address asked;
    // Cloudflare's at the address asked. A relay passing your node's answers on, or another name for it, is caught there,
    // and can't pick the page you sign in on; the finish's check of the answer's own address stays.
    @Test func aSignInsPageIsTheProvidersOwnAndReturnsToTheAddressAskedBeforeAnyoneSignsIn() async throws {
        let tx = self.tx
        func start(_ provider: SsoProvider, at authorize: String, asked: String = "https://keep.example.test") async -> (SignIn.Started?, String, Int) {
            let node = Node()
            node.origin = URL(string: asked)!
            started(node, at: authorize)
            do {
                let begun = try await signIn(node).0.start(provider, name: "iPhone")
                return (begun, "", node.sent.count)
            } catch let stop as SignIn.Stop {
                return (nil, stop.errorDescription ?? "", node.sent.count)
            } catch {
                return (nil, "\(error)", node.sent.count)
            }
        }
        // The provider's own page, returning to the address asked (however it is written): taken.
        for (provider, authorize) in [(SsoProvider.github, Self.page()), (.google, Self.page("google")), (.github, Self.page(back: "HTTPS://Keep.Example.Test:443"))] {
            #expect(await start(provider, at: authorize).0 != nil, "\(authorize)")
        }
        #expect(await start(.cloudflare, at: "https://keep.example.test/connect/sso/cloudflare/complete?tx=\(tx)").0 != nil)

        // At a pass-through relay's address: the node's own page returns to the node's own address, not the one asked.
        // Refused there, nothing more sent, naming the address asked and never the one the page named.
        let relayed = await start(.github, at: Self.page(), asked: "https://keep-example.test")
        #expect(relayed.0 == nil && relayed.2 == 1)
        #expect(relayed.1.contains("come back to another address") && relayed.1.contains("keep-example.test") && !relayed.1.contains("keep.example.test"), "\(relayed.1)")
        let cloudflare = await start(.cloudflare, at: "https://keep.example.test/connect/sso/cloudflare/complete?tx=\(tx)", asked: "https://keep-example.test")
        #expect(cloudflare.0 == nil && cloudflare.1.contains("keep-example.test") && !cloudflare.1.contains("keep.example.test"), "\(cloudflare.1)")

        // Not the provider's own page (a lookalike, another provider's, plain http, another port), or no single return.
        for (provider, authorize) in [
            (SsoProvider.github, "https://github.example.test/login/oauth/authorize?redirect_uri=https%3A%2F%2Fkeep.example.test%2Fconnect%2Fsso%2Fcallback%2Fgithub"),
            (.github, "https://github.com.example.test/login/oauth/authorize?redirect_uri=https%3A%2F%2Fkeep.example.test%2Fconnect%2Fsso%2Fcallback%2Fgithub"),
            (.github, "https://github.com:8443/login/oauth/authorize?redirect_uri=https%3A%2F%2Fkeep.example.test%2Fconnect%2Fsso%2Fcallback%2Fgithub"),
            (.github, "https://user@github.com/login/oauth/authorize?redirect_uri=https%3A%2F%2Fkeep.example.test%2Fconnect%2Fsso%2Fcallback%2Fgithub"),
            (.google, Self.page()),
            (.github, "https://github.com/login/oauth/authorize?state=x"),
            (.github, Self.page() + "&redirect_uri=https%3A%2F%2Fkeep-example.test%2Fconnect%2Fsso%2Fcallback%2Fgithub"),
            (.github, Self.page(back: "https://evil.keep.example.test")),
            (.cloudflare, "https://keep-example.test/connect/sso/cloudflare/complete?tx=\(tx)"),
        ] {
            let refused = await start(provider, at: authorize)
            #expect(refused.0 == nil && refused.1.contains("keep.example.test") && refused.1.contains("nothing was connected"), "\(provider) \(authorize): \(refused.1)")
            #expect(!refused.1.contains("github.example.test") && !refused.1.contains("keep-example.test") && !refused.1.contains("evil."), "\(refused.1)")
        }

        // The dev node's stand-in GitHub, on this machine: a Debug build's alone.
        let standIn = await start(.github, at: "http://127.0.0.1:8787/login/oauth/authorize?redirect_uri=https%3A%2F%2Fkeep.example.test%2Fconnect%2Fsso%2Fcallback%2Fgithub")
        #if DEBUG
        #expect(standIn.0 != nil, "\(standIn.1)")
        #else
        #expect(standIn.0 == nil)
        #endif
    }

    @Test func theNodesRefusalsAreSaidInPlainWords() {
        let said = { (status: Int, error: String, step: String) in SignIn.stop(status, Data(#"{"error":"\#(error)"}"#.utf8), at: step) }
        #expect(said(409, "device is already enrolled", "start") == .alreadyEnrolled)
        #expect(said(401, "clock skew exceeds 60 s", "start").errorDescription?.contains("clock") == true)
        #expect(said(403, "SSO provider is not enabled", "start") == .refused(SsoCallbackError.notConfigured.words))
        #expect(said(503, "node public origin is not configured", "start").errorDescription?.contains("no public address") == true)
        #expect(said(401, "SSO transaction expired or invalid", "finish").errorDescription?.contains("Start again") == true)
        #expect(said(429, "too many requests", "start").errorDescription?.contains("Wait a minute") == true)
        // Anything else as the node words it.
        #expect(said(403, "SSO provider was disabled or updated; try signing in again", "finish") == .refused("SSO provider was disabled or updated; try signing in again"))
        // Where Cloudflare Access reused a token, what to change, in core's words (CLOUDFLARE_REUSED_TOKEN), as the web says it.
        #expect(SsoCallbackError.expired.words.contains("Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'"))
        // Every reason a provider's answer can carry has words of its own.
        for code in ["access_denied", "expired", "provider_error", "not_configured", "invalid_state"] {
            #expect(SsoCallbackError(rawValue: code)?.words.isEmpty == false, "\(code)")
        }
    }
}
