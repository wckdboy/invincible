package sh.invincible.bot.core

import java.math.BigInteger
import java.net.URLEncoder
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.PublicKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Signing in (Easy Connect) as the web app, `inv connect` and the Apple app do it (its SignInTests), against a node that
 * answers as packages/node's sso.ts answers: what this phone sends is signed over core's bytes, and nothing of the node's
 * answers is taken without its proof, from another address than the one asked, or from a page elsewhere.
 */
class SignInTest {
    private val v = Fixture.vectors
    private val proof = v["nodeProofs"][0]
    private val proven = proof["node"].string!!
    private val another = proof["anotherNode"].string!!
    private val said = proof["proof"].string!!
    private val challenge = proof["challenge"].string!!

    private val tx = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcY"
    private val ticket = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"

    /** A node's answers, scripted, and what was sent to it. */
    private class Node(override var origin: String = "https://keep.example.test") : ConnectTransport {
        val answers = HashMap<String, Pair<Int, String>>()
        val sent = ArrayList<Triple<String, String, Json.Obj?>>()
        override suspend fun send(method: String, path: String, body: Json.Obj?, timeoutMs: Int): Pair<Int, ByteArray> {
            sent += Triple(method, path, body)
            val (status, text) = answers[path] ?: throw SignIn.Stop.Unreachable("Can't reach the node.")
            return status to text.toByteArray()
        }
    }

    private val params: ECParameterSpec =
        AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)

    private val publicKey: PublicKey = Base64Url.decode(v["identity"]["publicKey"].string!!)!!.let { point ->
        KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, 65))), params))
    }

    private fun verifies(message: ByteArray, raw: ByteArray): Boolean =
        Signature.getInstance("SHA256withECDSA").run {
            initVerify(publicKey)
            update(message)
            verify(EcdsaSignature.derFromRaw(raw))
        }

    private val signer = object : Signer {
        val key = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(v["identity"]["scalarHex"].string!!, 16), params))
        override val device = v["identity"]["device"].string!!
        override fun sign(message: ByteArray): ByteArray =
            Signature.getInstance("SHA256withECDSA").run {
                initSign(key)
                update(message)
                EcdsaSignature.rawFromDer(sign())
            }
    }

    private fun signIn(node: Node, debug: Boolean = false) = SignIn(signer, node, debug, challenge = { challenge }, now = { 1_797_206_400_000L })

    private fun enc(text: String) = URLEncoder.encode(text, "UTF-8")

    /** A provider's own sign-in page, returning to [back] (the node's callback at the address asked, unless a test says). */
    private fun page(provider: String = "github", back: String = "https://keep.example.test"): String {
        val callback = enc("$back/connect/sso/callback/$provider")
        return if (provider == "google") "https://accounts.google.com/o/oauth2/v2/auth?state=x&redirect_uri=$callback" else "https://github.com/login/oauth/authorize?state=x&redirect_uri=$callback"
    }

    private fun started(node: Node, by: String = proven, proof: String = said, at: String = page()) {
        node.answers["/connect/sso/start"] = 200 to """{"tx":"$tx","authorizeUrl":"$at","expiresAt":1797206700000,"node":"$by","proof":"$proof"}"""
    }

    /** The node's answer to an app's sign-in, from the node at [origin] (null: one that doesn't say). */
    private fun callback(ticket: String? = null, error: String? = null, origin: String? = "https://keep.example.test"): String {
        val said = ticket?.let { "&ticket=$it" } ?: error?.let { "&error=$it" } ?: ""
        val at = origin?.let { "&origin=${enc(it)}" } ?: ""
        return "invincible://sso-callback?tx=$tx$said$at"
    }

    private fun enrolled(node: String = proven, proof: String = said, awaiting: String = "null") =
        """{"enrolled":true,"device":"${signer.device}","name":"Pixel","scopes":["mind:read","chat"],"awaiting":$awaiting,"fleet":"KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio","fleetName":"homelab","node":"$node","nodeName":"keep","primaryName":"Invincible","proof":"$proof"}"""

    private inline fun <reified T : SignIn.Stop> refused(block: () -> Unit): T {
        try {
            block()
        } catch (e: SignIn.Stop) {
            if (e is T) return e
            fail("stopped otherwise: ${e::class.simpleName}: ${e.message}")
        }
        fail("not refused")
        throw AssertionError()
    }

    @Test fun whatANodeOffersIsReadAsTheWebReadsItAndNothingSaidIsInvitesAlone() = runBlocking {
        val node = Node()
        node.answers["/connect/methods"] = 200 to """{"v":1,"pair":true,"google":false,"cloudflare":true,"github":true,"cloudflareHint":false}"""
        assertEquals(listOf(SsoProvider.CLOUDFLARE, SsoProvider.GITHUB), SignIn.methods(node)?.offered)
        node.answers["/connect/methods"] = 200 to """{"v":1,"google":"yes","github":1}"""
        assertEquals(emptyList<SsoProvider>(), SignIn.methods(node)?.offered)
        node.answers["/connect/methods"] = 200 to """{"v":1,"google":true,"cloudflare":true,"github":true}"""
        // Offered in the order every app offers them.
        assertEquals(listOf(SsoProvider.GOOGLE, SsoProvider.CLOUDFLARE, SsoProvider.GITHUB), SignIn.methods(node)?.offered)
        // An older node answers, saying nothing of sign-in: invites alone. One that doesn't answer at all: nothing known.
        node.answers["/connect/methods"] = 404 to "not found"
        assertEquals(emptyList<SsoProvider>(), SignIn.methods(node)?.offered)
        assertNull(SignIn.methods(Node()))
    }

    @Test fun theStartIsSignedByThisPhoneReturnsToTheAppAndIsTakenOnlyWithTheNodesProof() = runBlocking {
        val node = Node()
        started(node)
        val start = signIn(node).start(SsoProvider.GITHUB, "Ada's Pixel")
        assertEquals(tx, start.tx)
        assertEquals(proven, start.node)
        assertTrue(start.authorize.startsWith("https://github.com/"))
        val (method, path, body) = node.sent.last()
        assertEquals("POST" to "/connect/sso/start", method to path)
        assertEquals("github", body["provider"].string)
        // The browser comes back to the app (invincible://sso-callback), not to a page.
        assertEquals("native", body["returnTo"].string)
        assertEquals("Ada's Pixel", body["name"].string)
        assertEquals(signer.device, body["device"].string)
        assertEquals(challenge, body["challenge"].string)
        assertEquals(1_797_206_400_000L, body["ts"].long)
        // Committed to the verifier it keeps, which isn't sent until the finish.
        assertEquals(Connect.sha256(start.verifier), body["clientCommitment"].string)
        assertFalse(body!!.text().contains(start.verifier))
        // Signed over core's bytes for exactly these fields.
        val fields = Connect.StartFields(SsoProvider.GITHUB, signer.device, "Ada's Pixel", "native", null, Connect.sha256(start.verifier), challenge, 1_797_206_400_000L)
        assertTrue(verifies(Connect.startSigningInput(fields), Base64Url.decode(body["sig"].string!!)!!))
    }

    @Test fun aStartWhoseNodeDoesntProveItselfIsRefused() = runBlocking {
        for ((by, proof) in listOf(another to said, proven to said.reversed(), "n_short" to said)) {
            val node = Node()
            started(node, by = by, proof = proof)
            refused<SignIn.Stop.Unproven> { runBlocking { signIn(node).start(SsoProvider.GOOGLE, "Pixel") } }
        }
    }

    @Test fun theFinishShowsTheVerifierIsSignedForTheNodeTheStartProvedAndThatNodeProvesItselfAgain() = runBlocking {
        val node = Node()
        started(node)
        val signIn = signIn(node)
        val start = signIn.start(SsoProvider.GITHUB, "Pixel")
        node.answers["/connect/sso/finish"] = 200 to enrolled(awaiting = """{"scopes":["fleet:admin","vault:write","brain:write"],"code":"482 913","expiresAt":1797292800000}""")
        val finished = signIn.finish(start, callback(ticket = ticket))
        // Everyday scopes at once; what runs the fleet waits for another device's approval, by its code.
        assertEquals(SignIn.Awaiting(listOf("fleet:admin", "vault:write", "brain:write"), "482 913", 1_797_292_800_000L), finished.awaiting)
        assertEquals(listOf("mind:read", "chat"), finished.scopes)
        assertEquals("keep", finished.nodeName)
        assertEquals("homelab", finished.fleetName)
        val (_, path, body) = node.sent.last()
        assertEquals("/connect/sso/finish", path)
        assertEquals(tx, body["tx"].string)
        assertEquals(ticket, body["ticket"].string)
        assertEquals(start.verifier, body["clientVerifier"].string)
        val sig = Base64Url.decode(body["sig"].string!!)!!
        assertTrue(verifies(Connect.finishSigningInput(tx, Connect.sha256(ticket), signer.device, proven, challenge, 1_797_206_400_000L), sig))
        assertFalse(verifies(Connect.finishSigningInput(tx, Connect.sha256(ticket), signer.device, another, challenge, 1_797_206_400_000L), sig))

        // Another node finishing, or the same node's proof failing: nothing of its answer is taken.
        for ((named, proof) in listOf(another to said, proven to said.reversed())) {
            node.answers["/connect/sso/finish"] = 200 to enrolled(named, proof)
            refused<SignIn.Stop.Unproven> { runBlocking { signIn.finish(start, callback(ticket = ticket)) } }
        }
    }

    @Test fun aCallbackForAnotherSignInOrWithItsProvidersNoIsNeverSentOn() = runBlocking {
        val node = Node()
        started(node, at = page("google"))
        val signIn = signIn(node)
        val start = signIn.start(SsoProvider.GOOGLE, "Pixel")
        val sent = node.sent.size
        val other = "BAIDBAUGBwgJCgsMDQ4PEBESExQVFhcY"
        val wrong = refused<SignIn.Stop.Refused> { runBlocking { signIn.finish(start, "invincible://sso-callback?tx=$other&ticket=$ticket&origin=https%3A%2F%2Fkeep.example.test") } }
        assertEquals("The sign-in came back for another sign-in than this one. Start again.", wrong.message)
        val no = refused<SignIn.Stop.Callback> { runBlocking { signIn.finish(start, callback(error = "access_denied")) } }
        assertEquals(SsoCallbackError.ACCESS_DENIED, no.error)
        refused<SignIn.Stop> { runBlocking { signIn.finish(start, "invincible://sso-callback?tx=$tx&ticket=$ticket&error=expired") } }
        assertEquals(sent, node.sent.size)
    }

    // H1 of Easy Connect's review (29 November 2026): a relay at an address of its own, forwarding everything to your node,
    // passes every proof the node gives, and the phone would be enrolled in your fleet at the relay's address. The node's
    // answer names its own address, which the relay can't rewrite: the sign-in is taken only where that is the address
    // this phone asked, and its refusal names the address asked, never the one the answer named (the re-check's L-a).
    @Test fun aSignInIsFinishedOnlyWhereItCameBackFromTheAddressThisPhoneAsked() = runBlocking {
        val node = Node()
        started(node)
        val signIn = signIn(node)
        val start = signIn.start(SsoProvider.GITHUB, "Pixel")
        node.answers["/connect/sso/finish"] = 200 to enrolled()
        val sent = node.sent.size

        node.origin = "https://keep-example.test"
        val elsewhere = refused<SignIn.Stop.Refused> { runBlocking { signIn.finish(start, callback(ticket = ticket)) } }
        assertTrue(elsewhere.message, elsewhere.message!!.contains("keep-example.test") && !elsewhere.message!!.contains("keep.example.test"))
        // One that doesn't say where it came from is refused too: no node of this app's era sends one so (no downgrade).
        node.origin = "https://keep.example.test"
        val unsaid = refused<SignIn.Stop.Refused> { runBlocking { signIn.finish(start, callback(ticket = ticket, origin = null)) } }
        assertTrue(unsaid.message, unsaid.message!!.contains("didn't say which address"))
        // Not even a provider's no is taken from another address.
        node.origin = "https://keep-example.test"
        refused<SignIn.Stop.Refused> { runBlocking { signIn.finish(start, callback(error = "access_denied")) } }
        assertEquals(sent, node.sent.size)

        // The same address, however it is written: case, a default port, a final dot.
        for ((asked, answered) in listOf(
            "https://keep.example.test" to "https://keep.example.test",
            "https://keep.example.test" to "HTTPS://Keep.Example.Test:443/",
            "https://keep.example.test" to "https://keep.example.test.",
            "https://keep.example.test." to "https://keep.example.test",
            "https://keep.example.test:8443" to "https://keep.example.test:08443",
            "http://127.0.0.1:7777" to "http://127.0.0.1:7777/",
        )) {
            node.origin = asked
            assertEquals("$asked $answered", proven, signIn.finish(start, callback(ticket = ticket, origin = answered)).node)
        }
        // Another port, scheme or name is another address (core's sameOrigin: localhost isn't 127.0.0.1's name here).
        for ((asked, answered) in listOf(
            "https://keep.example.test" to "https://keep.example.test:8443",
            "http://127.0.0.1:7777" to "http://127.0.0.1:7778",
            "http://127.0.0.1:7777" to "https://127.0.0.1:7777",
            "http://127.0.0.1:7777" to "http://localhost:7777",
            "https://keep.example.test" to "https://evil.keep.example.test",
        )) {
            node.origin = asked
            refused<SignIn.Stop.Refused> { runBlocking { signIn.finish(start, callback(ticket = ticket, origin = answered)) } }
        }
    }

    // A completion code (where the browser can't come back to the app): `ic2.<tx>.<ticket>.<address>`, taken only where its
    // address is the one this phone asked; an older node's two-part code names none and is refused saying to update it.
    @Test fun aCompletionCodeIsTakenOnlyWhereItsAddressIsTheOneAskedAndAnOlderNodesIsRefused() = runBlocking {
        val node = Node()
        started(node)
        val signIn = signIn(node)
        val start = signIn.start(SsoProvider.GITHUB, "Pixel", returnTo = Connect.RETURN_CODE)
        assertEquals("code", node.sent.last().third["returnTo"].string)
        node.answers["/connect/sso/finish"] = 200 to enrolled()
        val shownAt = { origin: String -> Base64Url.encode(origin.toByteArray()) }
        val sent = node.sent.size

        val older = refused<SignIn.Stop.Refused> { runBlocking { signIn.finishWithCode(start, "$tx.$ticket") } }
        assertTrue(older.message, older.message!!.contains("Update your node"))
        val elsewhere = refused<SignIn.Stop.Refused> { runBlocking { signIn.finishWithCode(start, "ic2.$tx.$ticket.${shownAt("https://keep-example.test")}") } }
        assertTrue(elsewhere.message, elsewhere.message!!.contains("keep.example.test") && !elsewhere.message!!.contains("keep-example.test"))
        refused<SignIn.Stop.Refused> { runBlocking { signIn.finishWithCode(start, "not a code") } }
        refused<SignIn.Stop.Refused> { runBlocking { signIn.finishWithCode(start, "ic2.BAIDBAUGBwgJCgsMDQ4PEBESExQVFhcY.$ticket.${shownAt("https://keep.example.test")}") } }
        assertEquals(sent, node.sent.size)

        val finished = signIn.finishWithCode(start, "  ic2.$tx.$ticket.${shownAt("https://keep.example.test")}\n")
        assertEquals(proven, finished.node)
        assertEquals(ticket, node.sent.last().third["ticket"].string)
    }

    // A sign-in's page over plain http only to this phone (a node under test); anywhere else, https.
    @Test fun aSignInsPageIsHttpsOrOnThisPhone() = runBlocking {
        for ((authorize, taken) in listOf(
            "https://github.example.test/login/oauth/authorize?state=x" to true,
            "http://127.0.0.1:8787/login/oauth/authorize?state=x" to true,
            "http://localhost:8787/login/oauth/authorize?state=x" to true,
            "http://[::1]:8787/login/oauth/authorize?state=x" to true,
            "http://github.example.test/login/oauth/authorize?state=x" to false,
            "http://192.0.2.10:8787/login/oauth/authorize?state=x" to false,
            "http://10.0.2.2:8787/login/oauth/authorize?state=x" to false,
            "http://127.0.0.1.example.test/login/oauth/authorize?state=x" to false,
            "https://user@github.com/login/oauth/authorize?state=x" to false,
            "https://github.com\\@evil.example.test/login" to false,
            "https://github.com/login?x=a b" to false,
            "javascript:alert(1)" to false,
            "intent://scan/#Intent;scheme=zxing;end" to false,
        )) {
            assertEquals(authorize, taken, SignIn.mayOpen(authorize))
        }
        // And a start naming one that isn't is refused.
        val node = Node()
        started(node, at = "javascript:alert(1)")
        refused<SignIn.Stop.Refused> { runBlocking { signIn(node).start(SsoProvider.GITHUB, "Pixel") } }
        Unit
    }

    // L-b of the re-check of 30 November 2026: the page you'd sign in on, checked right after the start, before you sign in
    // anywhere (core's signInPageProblem). Google's and GitHub's on their own host, returning to the address asked;
    // Cloudflare's at the address asked. A relay passing your node's answers on, or another name for it, is caught there,
    // and can't pick the page you sign in on; the finish's check of the answer's own address stays.
    @Test fun aSignInsPageIsTheProvidersOwnAndReturnsToTheAddressAskedBeforeAnyoneSignsIn() = runBlocking {
        suspend fun start(provider: SsoProvider, authorize: String, asked: String = "https://keep.example.test", debug: Boolean = false): Triple<SignIn.Started?, String, Int> {
            val node = Node(asked)
            started(node, at = authorize)
            return try {
                Triple(signIn(node, debug).start(provider, "Pixel"), "", node.sent.size)
            } catch (e: SignIn.Stop) {
                Triple(null, e.message ?: "", node.sent.size)
            }
        }
        // The provider's own page, returning to the address asked (however it is written): taken.
        for ((provider, authorize) in listOf(SsoProvider.GITHUB to page(), SsoProvider.GOOGLE to page("google"), SsoProvider.GITHUB to page(back = "HTTPS://Keep.Example.Test:443"))) {
            assertNotNull(authorize, start(provider, authorize).first)
        }
        assertNotNull(start(SsoProvider.CLOUDFLARE, "https://keep.example.test/connect/sso/cloudflare/complete?tx=$tx").first)

        // At a pass-through relay's address: the node's own page returns to the node's own address, not the one asked.
        // Refused there, nothing more sent, naming the address asked and never the one the page named.
        val relayed = start(SsoProvider.GITHUB, page(), asked = "https://keep-example.test")
        assertNull(relayed.first)
        assertEquals(1, relayed.third)
        assertTrue(relayed.second, relayed.second.contains("come back to another address") && relayed.second.contains("keep-example.test") && !relayed.second.contains("keep.example.test"))
        val cloudflare = start(SsoProvider.CLOUDFLARE, "https://keep.example.test/connect/sso/cloudflare/complete?tx=$tx", asked = "https://keep-example.test")
        assertNull(cloudflare.first)
        assertTrue(cloudflare.second, cloudflare.second.contains("keep-example.test") && !cloudflare.second.contains("keep.example.test"))

        // Not the provider's own page (a lookalike, another provider's, plain http, another port), or no single return.
        val back = enc("https://keep.example.test/connect/sso/callback/github")
        for ((provider, authorize) in listOf(
            SsoProvider.GITHUB to "https://github.example.test/login/oauth/authorize?redirect_uri=$back",
            SsoProvider.GITHUB to "https://github.com.example.test/login/oauth/authorize?redirect_uri=$back",
            SsoProvider.GITHUB to "https://github.com:8443/login/oauth/authorize?redirect_uri=$back",
            SsoProvider.GITHUB to "https://gist.github.com/login/oauth/authorize?redirect_uri=$back",
            SsoProvider.GITHUB to "http://github.com/login/oauth/authorize?redirect_uri=$back",
            SsoProvider.GOOGLE to page(),
            SsoProvider.GITHUB to "https://github.com/login/oauth/authorize?state=x",
            SsoProvider.GITHUB to "https://github.com/login/oauth/authorize?redirect_uri=nowhere",
            SsoProvider.GITHUB to page() + "&redirect_uri=" + enc("https://keep-example.test/connect/sso/callback/github"),
            SsoProvider.GITHUB to page(back = "https://evil.keep.example.test"),
            SsoProvider.GITHUB to page(back = "http://keep.example.test"),
            SsoProvider.GITHUB to page(back = "https://user@keep.example.test"),
            SsoProvider.CLOUDFLARE to "https://keep-example.test/connect/sso/cloudflare/complete?tx=$tx",
            SsoProvider.CLOUDFLARE to "https://user@keep.example.test/connect/sso/cloudflare/complete?tx=$tx",
        )) {
            val (begun, words, _) = start(provider, authorize)
            assertNull("$provider $authorize", begun)
            assertTrue("$provider $authorize: $words", words.contains("keep.example.test") && words.contains("nothing was connected"))
            assertFalse(words, words.contains("github.example.test") || words.contains("keep-example.test") || words.contains("evil."))
        }

        // The dev node's stand-in GitHub, on this phone (an emulator's computer, through adb reverse): a debug build's alone.
        val standIn = "http://127.0.0.1:8787/login/oauth/authorize?redirect_uri=$back"
        assertNotNull(start(SsoProvider.GITHUB, standIn, debug = true).first)
        assertNull(start(SsoProvider.GITHUB, standIn, debug = false).first)
    }

    @Test fun theNodesRefusalsAreSaidInPlainWords() {
        fun said(status: Int, error: String, step: String) = SignIn.stop(status, """{"error":"$error"}""".toByteArray(), step)
        assertTrue(said(409, "device is already enrolled", "start") is SignIn.Stop.AlreadyEnrolled)
        assertTrue(said(401, "clock skew exceeds 60 s", "start").message!!.contains("clock"))
        assertEquals(SsoCallbackError.NOT_CONFIGURED.words, said(403, "SSO provider is not enabled", "start").message)
        assertTrue(said(503, "node public origin is not configured", "start").message!!.contains("no public address"))
        assertTrue(said(401, "SSO transaction expired or invalid", "finish").message!!.contains("Start again"))
        assertTrue(said(429, "too many requests", "start").message!!.contains("Wait a minute"))
        assertTrue(said(502, "", "start") is SignIn.Stop.Unreachable)
        // Anything else as the node words it.
        assertEquals("SSO provider was disabled or updated; try signing in again", said(403, "SSO provider was disabled or updated; try signing in again", "finish").message)
        // Where Cloudflare Access reused a token, what to change, in core's words (CLOUDFLARE_REUSED_TOKEN), as the web says it.
        assertTrue(SsoCallbackError.EXPIRED.words.contains("Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'"))
        for (code in listOf("access_denied", "expired", "provider_error", "not_configured", "invalid_state")) assertTrue(code, SsoCallbackError.of(code)!!.words.isNotEmpty())
    }
}
