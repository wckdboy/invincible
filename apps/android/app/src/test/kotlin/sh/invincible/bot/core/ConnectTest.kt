package sh.invincible.bot.core

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.PublicKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Easy Connect as `packages/core/src/connect.ts` makes it, checked against what core itself made (the vectors' `connect`),
 * as the Apple app's ConnectTests check it: a sign-in's start and finish signed over core's bytes by this phone's key,
 * every link and completion code read as core reads it, and one node's address told from another's as core tells it.
 */
class ConnectTest {
    private val v = Fixture.vectors
    private val connect = v["connect"]

    private val params: ECParameterSpec =
        AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)

    private fun publicKey(point: ByteArray): PublicKey {
        val x = BigInteger(1, point.copyOfRange(1, 33))
        val y = BigInteger(1, point.copyOfRange(33, 65))
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), params))
    }

    private val key = publicKey(Base64Url.decode(v["identity"]["publicKey"].string!!)!!)

    private fun verifies(message: ByteArray, raw: ByteArray): Boolean =
        Signature.getInstance("SHA256withECDSA").run {
            initVerify(key)
            update(message)
            verify(EcdsaSignature.derFromRaw(raw))
        }

    /** The fake scalar's key, signing as a phone's Keystore key would. */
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

    @Test fun theDomainsProvidersAndWhatWaitsForApprovalAreCores() {
        val c = connect["constants"]
        assertEquals(c["startDomain"].string, Connect.START_DOMAIN)
        assertEquals(c["finishDomain"].string, Connect.FINISH_DOMAIN)
        assertEquals(c["providers"].list.map { it.string }, SsoProvider.entries.map { it.id })
        assertEquals(c["approvalScopes"].list.map { it.string }, Connect.APPROVAL_SCOPES)
        assertEquals(c["txTtlMs"].long, Connect.TX_TTL_MS)
        assertEquals(c["ticketTtlMs"].long, Connect.TICKET_TTL_MS)
        // An app's own return is among core's returns: its start is in the vectors.
        assertTrue(connect["ssoStart"].list.any { it["fields"]["returnTo"].string == Connect.RETURN_NATIVE })
        assertTrue(connect["ssoStart"].list.any { it["fields"]["returnTo"].string == Connect.RETURN_CODE })
    }

    @Test fun theStartIsSignedOverCoresBytesByteForByte() {
        val starts = connect["ssoStart"].list
        assertEquals(4, starts.size)
        for (s in starts) {
            val f = s["fields"]
            val fields = Connect.StartFields(
                provider = SsoProvider.of(f["provider"].string!!)!!,
                device = f["device"].string!!,
                name = f["name"].string!!,
                returnTo = f["returnTo"].string!!,
                loopbackPort = f["loopbackPort"].long?.toInt(),
                clientCommitment = f["clientCommitment"].string!!,
                challenge = f["challenge"].string!!,
                ts = f["ts"].long!!,
            )
            val input = Connect.startSigningInput(fields)
            assertEquals(s["signingInput"].string, String(input, Charsets.UTF_8))
            // Core's signature holds over these bytes, under this phone's key, and over no others (a moment later's).
            val theirs = Base64Url.decode(s["signature"].string!!)!!
            assertTrue(verifies(input, theirs))
            assertFalse(verifies(Connect.startSigningInput(fields.copy(ts = fields.ts + 1)), theirs))
            // This phone's own (ECDSA is randomized): 64 raw bytes that hold over core's bytes.
            val ours = signer.sign(input)
            assertEquals(64, ours.size)
            assertTrue(verifies(s["signingInput"].string!!.toByteArray(Charsets.UTF_8), ours))
            assertEquals(signer.device, fields.device)
        }
    }

    @Test fun theStartCommitsToTheVerifierTheFinishShows() {
        val verifier = connect["ssoFinish"][0]["clientVerifier"].string!!
        assertEquals(connect["ssoStart"][0]["fields"]["clientCommitment"].string, Connect.sha256(verifier))
        val fresh = Connect.verifier()
        assertEquals(32, Base64Url.decode(fresh)!!.size)
        assertNotEquals(fresh, Connect.verifier())
    }

    @Test fun theFinishIsSignedOverCoresBytesForTheNodeTheStartProvedAndNoOther() {
        val finishes = connect["ssoFinish"].list
        assertEquals(2, finishes.size)
        for (f in finishes) {
            assertEquals(f["ticketHash"].string, Connect.sha256(f["ticket"].string!!))
            val input = Connect.finishSigningInput(f["tx"].string!!, f["ticketHash"].string!!, f["device"].string!!, f["node"].string!!, f["challenge"].string!!, f["ts"].long!!)
            assertEquals(f["signingInput"].string, String(input, Charsets.UTF_8))
            val theirs = Base64Url.decode(f["signature"].string!!)!!
            assertTrue(verifies(input, theirs))
            // The same finish for the other node is other bytes: that node refuses it.
            val other = finishes.first { it["node"].string != f["node"].string }["node"].string!!
            assertFalse(verifies(Connect.finishSigningInput(f["tx"].string!!, f["ticketHash"].string!!, f["device"].string!!, other, f["challenge"].string!!, f["ts"].long!!), theirs))
        }
    }

    /** What ConnectLink.parse gave, as core's vectors write it. */
    private fun written(link: ConnectLink?): Json = when (link) {
        null -> Json.Null
        is ConnectLink.Invite -> Json.obj("kind" to "invite", "invite" to link.invite, "origin" to (link.origin ?: Json.Null))
        is ConnectLink.Node -> Json.obj("kind" to "connect", "origin" to link.origin, "provider" to link.provider?.id)
        is ConnectLink.SsoCallback -> Json.obj("kind" to "sso-callback", "tx" to link.tx, "ticket" to link.ticket, "error" to link.error?.code, "origin" to link.origin)
    }

    @Test fun everyLinkIsReadAsCoreReadsItAndWhatCoreRefusesIsRefused() {
        val links = connect["links"].list
        assertTrue(links.size >= 80)
        // Among them: plain http to anything but loopback, and an emulator's alias for its host (10.0.2.2), refused.
        assertTrue(links.any { it["raw"].string!!.startsWith("http://10.0.2.2") && it["parsed"] == Json.Null })
        assertTrue(links.any { it["raw"].string!!.startsWith("http://keep.example.test") && it["parsed"] == Json.Null })
        for (link in links) {
            val raw = link["raw"].string!!
            assertEquals(raw.take(100), link["parsed"]!!.canonical(), written(ConnectLink.parse(raw)).canonical())
        }
    }

    @Test fun aLinkThatJoinsIsAnInviteOrANodeNeverAnAppsCallback() {
        for (link in connect["links"].list) {
            val parsed = ConnectLink.parse(link["raw"].string!!) ?: continue
            assertEquals(link["raw"].string!!.take(80), link["parsed"]["kind"].string != "sso-callback", parsed.joins)
        }
    }

    @Test fun everyCompletionCodeIsReadAsCoreReadsIt() {
        val codes = connect["codes"]
        assertEquals(codes["prefix"].string, CompletionCode.PREFIX)
        val cases = codes["cases"].list
        assertTrue(cases.size >= 15)
        // Among them: an older node's, which names no address, and codes naming no address core would take.
        assertTrue(cases.any { it["parsed"]["v"].long == 1L })
        assertTrue(cases.count { it["parsed"] == Json.Null } >= 8)
        for (c in cases) {
            val got = CompletionCode.parse(c["raw"].string!!)
            val want = c["parsed"]
            if (want == null || want == Json.Null) {
                assertNull(c["raw"].string, got)
                continue
            }
            assertEquals(c["raw"].string, CompletionCode(want["v"].long!!.toInt(), want["tx"].string!!, want["ticket"].string!!, want["origin"].string), got)
        }
    }

    // core's sameOrigin, as core's own test holds it (packages/core/test/connect.test.ts).
    @Test fun oneNodesAddressHoweverItIsWrittenAndNothingThatIsntAnOrigin() {
        for ((a, b) in listOf(
            "https://node.example.test" to "https://node.example.test/",
            "https://node.example.test" to "HTTPS://Node.Example.Test:443",
            "https://node.example.test" to "https://node.example.test.",
            "https://node.example.test:8443" to "https://node.example.test:08443",
            "http://127.0.0.1:7778" to "http://127.0.0.1:7778/",
            "http://[::1]:7778" to "http://[::1]:7778/",
        )) {
            assertTrue("$a $b", Origins.same(a, b))
            assertTrue("$b $a", Origins.same(b, a))
        }
        for ((a, b) in listOf(
            "https://node.example.test" to "https://node-example.test",
            "https://node.example.test" to "https://evil.node.example.test",
            "https://node.example.test" to "https://node.example.test:8443",
            "http://127.0.0.1:7778" to "http://127.0.0.1:7779",
            "http://127.0.0.1:7778" to "https://127.0.0.1:7778",
            // A name on this phone isn't its address: the app asks the one it was given.
            "http://127.0.0.1:7778" to "http://localhost:7778",
            "http://node.example.test" to "http://node.example.test",
            // An emulator's alias for its host is no origin of core's.
            "http://10.0.2.2:7778" to "http://10.0.2.2:7778",
            "https://user@node.example.test" to "https://node.example.test",
            "" to "",
        )) {
            assertFalse("$a $b", Origins.same(a, b))
        }
    }

    @Test fun aStrictOriginIsHttpsOrLoopbackAndNothingAfterItsPort() {
        assertEquals("https://keep.example.test", Origins.strict("https://keep.example.test"))
        assertEquals("http://127.0.0.1:7777", Origins.strict("http://127.0.0.1:7777/"))
        assertNull(Origins.strict("http://192.0.2.10"))
        assertNull(Origins.strict("http://10.0.2.2:8443"))
        assertNull(Origins.strict("https://keep.example.test/path"))
        assertNull(Origins.strict("https://user@keep.example.test"))
        // A host core would first rewrite is refused here, never read otherwise (the parser's strict part).
        assertNull(Origins.strict("http://127.1:7777"))
        assertNull(Origins.strict("https://käse.example.test"))
        assertNull(Origins.strict("https://[0:0:0:0:0:0:0:1]"))
    }

    @Test fun anAddressInWordsIsItsHostInFullAndItsPort() {
        assertEquals("keep.example.test", Connect.place("https://keep.example.test"))
        assertEquals("127.0.0.1:7778", Connect.place("http://127.0.0.1:7778"))
        assertEquals("[::1]:8443", Connect.place("https://[::1]:8443"))
        val long = "keep.a-very-long-name-someone-chose-to-look-like-yours.example.test"
        assertEquals(long, Connect.place("https://$long"))
    }

    @Test fun aDeviceNameIsHeldToCoresRule() {
        assertEquals("Ada's Pixel", Connect.deviceName("  Ada's Pixel  "))
        // No control characters, line separators or bidirectional overrides.
        assertEquals("AdaleXip", Connect.deviceName("Ada\u202EleXip\n"))
        // At most 64 UTF-16 units, never half a character.
        val long = Connect.deviceName("😀".repeat(40))
        assertEquals(64, long.length)
        assertEquals(32, long.codePointCount(0, long.length))
    }
}
