package sh.invincible.bot.app

import java.math.BigInteger
import java.net.URLEncoder
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPrivateKeySpec
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.core.Base64Url
import sh.invincible.bot.core.ConnectTransport
import sh.invincible.bot.core.EcdsaSignature
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.PairTransport
import sh.invincible.bot.core.SignIn
import sh.invincible.bot.core.Signer
import sh.invincible.bot.core.SsoProvider
import sh.invincible.bot.core.get
import sh.invincible.bot.core.string

/**
 * Join, the one screen's model (JoinModel), as the Apple app's PairingModel holds it, against nodes that answer as
 * packages/node's sso.ts and pairing answer: what a link opened in the app does and doesn't ask, which addresses are
 * nodes, what is offered, and that a sign-in opens nothing before its page is checked, finishes only from the address
 * asked, and opens the app at once only where nothing waits for another device's approval.
 */
class JoinModelTest {
    private val v = Json.parse(javaClass.classLoader!!.getResource("core-vectors.json")!!.readText())
    private val proof = v["nodeProofs"][0]
    private val token = v["pairing"]["token"].string!!
    private val tx = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcY"
    private val ticket = "QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"
    private val asked = "https://keep.example.test"

    private val params: ECParameterSpec =
        AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)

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

    private fun enc(text: String) = URLEncoder.encode(text, "UTF-8")

    /** Every node's answers, by its address, and every request any of them was sent. */
    private class Nodes {
        val answers = HashMap<String, HashMap<String, Pair<Int, String>>>()
        val sent = ArrayList<Pair<String, String>>()
        fun at(origin: String) = answers.getOrPut(origin) { HashMap() }
        fun transport(origin: String) = object : ConnectTransport {
            override val origin = origin
            override suspend fun send(method: String, path: String, body: Json.Obj?, timeoutMs: Int): Pair<Int, ByteArray> {
                sent += origin to path
                val (status, text) = answers[origin]?.get(path) ?: throw SignIn.Stop.Unreachable("Can't reach $origin.")
                return status to text.toByteArray()
            }
        }
        val pairing = ArrayList<String>()
        fun pair(origin: String) = PairTransport { path, _ ->
            pairing += "$origin$path"
            throw sh.invincible.bot.core.Joining.Stop.Unreachable("no answer")
        }
    }

    private inner class Made(val debug: Boolean = false) {
        val nodes = Nodes()
        val opened = ArrayList<String>()
        val kept = ArrayList<PairedNode>()
        val paired = ArrayList<PairedNode>()
        var browser = true
        val model = JoinModel(
            debug = debug,
            defaultName = "Invincible app on Pixel",
            key = { signer },
            open = { url -> opened += url; browser },
            keep = { kept += it },
            paired = { paired += it },
            connect = nodes::transport,
            pair = nodes::pair,
            pause = {},
            signInWith = { s, t, d -> SignIn(s, t, d, challenge = { proof["challenge"].string!! }, now = { 1_797_206_400_000L }) },
        )

        fun offers(origin: String = asked, methods: String = """{"v":1,"pair":true,"google":true,"cloudflare":false,"github":true}""") {
            nodes.at(origin)["/connect/methods"] = 200 to methods
        }

        fun starts(origin: String = asked, back: String = origin) {
            val page = "https://github.com/login/oauth/authorize?state=x&redirect_uri=${enc("$back/connect/sso/callback/github")}"
            nodes.at(origin)["/connect/sso/start"] = 200 to """{"tx":"$tx","authorizeUrl":"$page","expiresAt":1797206700000,"node":"${proof["node"].string}","proof":"${proof["proof"].string}"}"""
        }

        fun finishes(origin: String = asked, awaiting: String = """{"scopes":["fleet:admin","vault:write","brain:write"],"code":"482 913","expiresAt":1797292800000}""") {
            nodes.at(origin)["/connect/sso/finish"] = 200 to """{"enrolled":true,"device":"${signer.device}","name":"Pixel","scopes":["mind:read","chat"],"awaiting":$awaiting,"fleet":"KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio","fleetName":"homelab","node":"${proof["node"].string}","nodeName":"keep","primaryName":"Invincible","proof":"${proof["proof"].string}"}"""
        }

        /** Typed in, asked, offered: ready to sign in. */
        suspend fun ready(origin: String = asked) {
            offers(origin)
            model.edit(origin)
            model.toAsk()?.let { model.look(it) }
        }
    }

    private fun callback(origin: String? = asked, said: String = "&ticket=$ticket") =
        "invincible://sso-callback?tx=$tx$said" + (origin?.let { "&origin=${enc(it)}" } ?: "")

    // A link opened in the app (or a code scanned: the same seam) can name any address: it fills the field, and its node is
    // asked nothing until you go on (Easy Connect's review, L1).
    @Test fun aLinkOpenedInTheAppFillsTheFieldAndAsksNothingUntilContinue() = runBlocking {
        val m = Made()
        m.offers()
        m.model.take("invincible://connect?origin=${enc(asked)}&provider=github")
        val s = m.model.state.value
        assertEquals(asked, s.link)
        assertEquals(SsoProvider.GITHUB, s.chosen)
        assertTrue(m.model.waitsForYou())
        assertNull(m.model.toAsk())
        assertTrue(m.nodes.sent.isEmpty())
        // Continue asks it; its sign-in is then offered, the provider the link chose first.
        m.model.lookUp()
        assertEquals(asked, m.model.toAsk())
        m.model.look(m.model.toAsk()!!)
        assertEquals(listOf(asked to "/connect/methods"), m.nodes.sent)
        assertEquals(listOf(SsoProvider.GITHUB, SsoProvider.GOOGLE), m.model.offered())

        // An address typed is asked once the field rests on it, as Apple's is; an invite opened is its own way in.
        val typed = Made()
        typed.model.edit("keep.example.test")
        assertEquals(asked, typed.model.toAsk())
        val invited = Made()
        invited.model.take("invincible://pair?invite=$token&origin=${enc(asked)}")
        assertEquals("$asked/#pair=$token", invited.model.state.value.link)
        assertTrue(invited.model.target() is JoinModel.Target.Invite)
        assertNull(invited.model.toAsk())
        assertFalse(invited.model.waitsForYou())
        // A link handed over while a sign-in is under way leaves it alone.
        val busy = Made()
        busy.ready()
        busy.starts()
        busy.model.signIn(SsoProvider.GITHUB)
        busy.model.take("invincible://connect?origin=${enc("https://evil.example.test")}")
        assertEquals(asked, busy.model.state.value.link)
    }

    // Easy Connect's review: an invite link whose address holds a user reads as one node and goes to another.
    @Test fun anInviteLinkWhoseAddressHoldsAUserIsRefusedAndAsksNoOne() = runBlocking {
        val m = Made()
        m.model.edit("https://keep.example.test@evil.example.test/#pair=$token")
        assertTrue(m.model.target() is JoinModel.Target.Invite)
        m.model.ask()
        val s = m.model.state.value
        assertEquals(JoinModel.Stage.Entering, s.stage)
        assertTrue(s.problem, s.problem!!.contains("an @ before its host"))
        assertTrue(m.nodes.pairing.isEmpty())
        // As an address to sign in to, it's no node's: nothing is asked, and the field says why.
        assertNull(JoinModel.target("https://user@keep.example.test", debug = false))
        assertTrue(JoinModel.unsaid("https://user@keep.example.test", debug = false)!!.contains("@"))
    }

    // Only https, or plain http to this phone; an emulator's computer (10.0.2.2) in a debug build alone (3350ca50).
    @Test fun aNodesAddressIsHttpsOrThisPhoneAndAnEmulatorsComputerInADebugBuildAlone() {
        for (debug in listOf(false, true)) {
            assertEquals(JoinModel.Target.Node("https://keep.example.test", null), JoinModel.target("keep.example.test", debug))
            assertEquals(JoinModel.Target.Node("https://keep.example.test:8443", null), JoinModel.target("https://Keep.Example.Test:8443/", debug))
            assertEquals(JoinModel.Target.Node("http://127.0.0.1:7777", null), JoinModel.target("http://127.0.0.1:7777", debug))
            assertNull(JoinModel.target("http://192.0.2.10:7777", debug))
            assertNull(JoinModel.target("http://keep.example.test", debug))
            assertNull(JoinModel.target("https://keep.example.test/evil", debug))
            assertTrue(JoinModel.unsaid("http://192.0.2.10:7777", debug)!!.contains("HTTPS"))
        }
        assertNull(JoinModel.target("http://10.0.2.2:7777", debug = false))
        assertEquals(JoinModel.Target.Node("http://10.0.2.2:7777", null), JoinModel.target("http://10.0.2.2:7777", debug = true))
        assertNull(JoinModel.target("http://10.0.2.2.example.test:7777", debug = true))
    }

    @Test fun joinOffersWhatTheNodeOffersAndNothingForAnInviteOrANodeThatSaysNothing() = runBlocking {
        val m = Made()
        m.ready()
        assertEquals(listOf(SsoProvider.GOOGLE, SsoProvider.GITHUB), m.model.offered())
        // Another address in the field: what the last one offered isn't offered for it.
        m.model.edit("https://other.example.test")
        assertEquals(emptyList<SsoProvider>(), m.model.offered())
        // A node that doesn't answer, or says nothing of sign-in: nothing offered.
        m.model.look("https://other.example.test")
        assertEquals(emptyList<SsoProvider>(), m.model.offered())
        assertNull(m.model.state.value.offer!!.methods)
        m.model.edit("$asked/#pair=$token")
        assertEquals(emptyList<SsoProvider>(), m.model.offered())
    }

    // L-b: right after the start, the page it names is checked before anything opens. A relay passing your node's answers on
    // names your node's own page, which returns to your node's address, not the one asked: refused, nothing opened.
    @Test fun nothingOpensBeforeTheStartsPageIsWhereTheAddressAskedPutsIt() = runBlocking {
        val m = Made()
        val relay = "https://keep-example.test"
        m.ready(relay)
        m.starts(relay, back = asked)
        m.model.signIn(SsoProvider.GITHUB)
        assertTrue(m.opened.isEmpty())
        val s = m.model.state.value
        assertEquals(JoinModel.Stage.Entering, s.stage)
        assertTrue(s.problem, s.problem!!.contains("keep-example.test") && !s.problem.contains("keep.example.test"))
        // A provider the node doesn't offer starts nothing.
        val n = Made()
        n.ready()
        n.starts()
        n.model.signIn(SsoProvider.CLOUDFLARE)
        assertTrue(n.nodes.sent.none { it.second == "/connect/sso/start" })
    }

    // H1: the browser's answer is taken only where it names the address asked; refused, nothing is kept or opened.
    @Test fun theBrowsersAnswerIsTakenOnlyFromTheAddressAskedAndWhatWaitsIsShownByItsCode() = runBlocking {
        val m = Made()
        m.ready()
        m.starts()
        m.finishes()
        m.model.signIn(SsoProvider.GITHUB)
        assertEquals(1, m.opened.size)
        assertTrue(m.opened[0].startsWith("https://github.com/login/oauth/authorize"))
        assertEquals(JoinModel.Stage.SigningIn(SsoProvider.GITHUB, opened = true), m.model.state.value.stage)

        m.model.answer(callback(origin = "https://keep-example.test"))
        var s = m.model.state.value
        assertEquals(JoinModel.Stage.Entering, s.stage)
        assertTrue(s.problem, s.problem!!.contains("keep.example.test") && !s.problem.contains("keep-example.test"))
        assertTrue(m.kept.isEmpty() && m.paired.isEmpty())
        assertTrue(m.nodes.sent.none { it.second == "/connect/sso/finish" })
        // That sign-in is over: an answer after it finishes nothing. (Each answer is another: a sign-in's tx is random, and
        // the browser gives one answer once.)
        m.model.answer(callback(said = "&ticket=" + "R".repeat(43)))
        assertTrue(m.nodes.sent.none { it.second == "/connect/sso/finish" })

        // From the address asked: signed in for everyday use; fleet:admin, vault:write and brain:write wait for another
        // device's approval, by the code shown. The pairing is kept at once, and the app opens on it only once you go on.
        m.model.signIn(SsoProvider.GITHUB)
        m.model.answer(callback())
        s = m.model.state.value
        assertEquals(JoinModel.Stage.SignedIn("482 913"), s.stage)
        assertEquals(1, m.kept.size)
        assertEquals(asked, m.kept[0].origin)
        assertEquals(proof["node"].string, m.kept[0].nodeId)
        assertTrue(m.paired.isEmpty())
        m.model.carryOn()
        assertEquals(m.kept, m.paired)
        // Left as a new one's, for a phone that forgets its node later.
        assertEquals(JoinModel.Stage.Entering, m.model.state.value.stage)
        assertEquals("", m.model.state.value.link)
    }

    // Where the browser's answer started the app (Invincible closed meanwhile), Android hands the activity that intent again
    // each time it is made again (a turn of the phone): with a new sign-in under way, the old answer, come again, must
    // change nothing, never end the new sign-in as one "for another sign-in".
    @Test fun anOldAnswerHandedAgainLeavesANewSignInAlone() = runBlocking {
        val m = Made()
        m.ready()
        m.starts()
        m.finishes()
        val old = "invincible://sso-callback?tx=BAIDBAUGBwgJCgsMDQ4PEBESExQVFhcY&ticket=$ticket&origin=${enc(asked)}"
        m.model.answer(old)
        assertTrue(m.model.state.value.problem!!.contains("Start again"))
        m.model.signIn(SsoProvider.GITHUB)
        val under = m.model.state.value
        assertEquals(JoinModel.Stage.SigningIn(SsoProvider.GITHUB, opened = true), under.stage)
        m.model.answer(old)
        assertEquals(under, m.model.state.value)
        assertTrue(m.nodes.sent.none { it.second == "/connect/sso/finish" })
        // Its own answer still finishes it.
        m.model.answer(callback())
        assertEquals(JoinModel.Stage.SignedIn("482 913"), m.model.state.value.stage)
    }

    @Test fun aSignInWithNothingWaitingOpensTheAppAtOnce() = runBlocking {
        val m = Made()
        m.ready()
        m.starts()
        m.finishes(awaiting = "null")
        m.model.signIn(SsoProvider.GITHUB)
        m.model.answer(callback())
        assertEquals(1, m.paired.size)
        assertTrue(m.kept.isEmpty())
        assertEquals(JoinModel.Stage.Entering, m.model.state.value.stage)
    }

    @Test fun anAnswerWithNoSignInUnderWayFinishesNothingAndNoBrowserIsSaidSo() = runBlocking {
        val m = Made()
        m.ready()
        m.finishes()
        m.model.answer(callback())
        assertTrue(m.model.state.value.problem!!.contains("Start again"))
        assertTrue(m.nodes.sent.none { it.second == "/connect/sso/finish" })
        // No browser to open the page: said, and the sign-in ends there.
        m.starts()
        m.browser = false
        m.model.signIn(SsoProvider.GITHUB)
        assertEquals(JoinModel.Stage.Entering, m.model.state.value.stage)
        assertTrue(m.model.state.value.problem!!.contains("browser"))
        m.browser = true
        m.model.answer(callback())
        assertTrue(m.nodes.sent.none { it.second == "/connect/sso/finish" })
    }

    // Where the browser can't come back: the node's page shows `ic2.<tx>.<ticket>.<address>`, taken only where its address is
    // the one asked; an older node's two-part code is refused saying to update it. A refused code can be pasted again.
    @Test fun aCompletionCodeIsTakenOnlyWhereItsAddressIsTheOneAsked() = runBlocking {
        val m = Made()
        m.ready()
        m.starts()
        m.finishes()
        m.model.signIn(SsoProvider.GITHUB)
        // Didn't come back: the same sign-in by a code instead.
        m.model.signIn(SsoProvider.GITHUB, byCode = true)
        assertEquals(JoinModel.Stage.SigningIn(SsoProvider.GITHUB, byCode = true, opened = true), m.model.state.value.stage)
        assertEquals(2, m.opened.size)
        val shownAt = { origin: String -> Base64Url.encode(origin.toByteArray()) }

        m.model.editCode("ic2.$tx.$ticket.${shownAt("https://keep-example.test")}")
        m.model.finishWithCode()
        var s = m.model.state.value
        assertEquals(JoinModel.Stage.SigningIn(SsoProvider.GITHUB, byCode = true, opened = true), s.stage)
        assertTrue(s.problem, s.problem!!.contains("keep.example.test") && !s.problem.contains("keep-example.test"))
        m.model.editCode("$tx.$ticket")
        m.model.finishWithCode()
        assertTrue(m.model.state.value.problem!!.contains("Update your node"))
        assertTrue(m.nodes.sent.none { it.second == "/connect/sso/finish" })

        m.model.editCode("ic2.$tx.$ticket.${shownAt(asked)}")
        m.model.finishWithCode()
        s = m.model.state.value
        assertEquals(JoinModel.Stage.SignedIn("482 913"), s.stage)
        assertEquals(1, m.kept.size)
    }

    // The name a start carries is core's DeviceName (no control characters, line separators or bidirectional overrides):
    // one that holds nothing else is the default.
    @Test fun theNameSentIsCoresDeviceNameOrTheDefault() = runBlocking {
        val nodes = Nodes()
        val names = ArrayList<String?>()
        val model = JoinModel(
            debug = false, defaultName = "x", key = { signer }, open = { true }, keep = {}, paired = {},
            connect = { origin ->
                val real = nodes.transport(origin)
                object : ConnectTransport by real {
                    override suspend fun send(method: String, path: String, body: Json.Obj?, timeoutMs: Int): Pair<Int, ByteArray> {
                        if (path == "/connect/sso/start") names += body["name"].string
                        return real.send(method, path, body, timeoutMs)
                    }
                }
            },
            signInWith = { s, t, d -> SignIn(s, t, d, challenge = { proof["challenge"].string!! }, now = { 1_797_206_400_000L }) },
        )
        nodes.at(asked)["/connect/methods"] = 200 to """{"v":1,"github":true}"""
        nodes.at(asked)["/connect/sso/start"] = 200 to """{"tx":"$tx","authorizeUrl":"https://github.com/login/oauth/authorize?redirect_uri=${enc("$asked/connect/sso/callback/github")}","expiresAt":1797206700000,"node":"${proof["node"].string}","proof":"${proof["proof"].string}"}"""
        model.edit(asked)
        model.look(asked)
        model.rename("  \u202E\u2028  ")
        model.signIn(SsoProvider.GITHUB)
        model.cancel()
        model.rename("Ada's\u202E Pixel\n")
        model.signIn(SsoProvider.GITHUB)
        assertEquals(listOf(JoinModel.DEFAULT_NAME, "Ada's Pixel"), names)
    }
}
