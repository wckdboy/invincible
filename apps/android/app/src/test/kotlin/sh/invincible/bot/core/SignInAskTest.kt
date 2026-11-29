package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A signed-in device's ask (SignInAsk) said as the web says it (views/fleet.ts' pairingCard, SCOPE_INFO), never as a
 * device asking to join; and offered for approval only where this phone holds every scope it asks for, as the node
 * requires. The approval scopes are core's (the vectors' connect.constants.approvalScopes).
 */
class SignInAskTest {
    private val approval = Fixture.vectors["connect"]!!["constants"]!!["approvalScopes"].list.map { it.string!! }

    private fun ask(via: String?, scopes: List<String> = approval) = Json.obj(
        "invite" to "sso.abc",
        "device" to "d_phone",
        "name" to "Ada's laptop",
        "kind" to "client",
        "sas" to "123456",
        "requestedAt" to 1_000,
        "conflict" to false,
        "via" to via,
        "scopes" to Json.Arr(scopes.map { Json.of(it) }),
    )

    @Test fun approvalScopesAreCores() {
        assertEquals(listOf("fleet:admin", "vault:write", "brain:write"), approval)
    }

    @Test fun aSignInAskIsSaidAsTheWebSaysIt() {
        val w = SignInAsk.of(ask("google"))!!
        assertEquals("Ada's laptop signed in with Google", w.caption)
        val plain = "Invite, approve and revoke devices; decide approvals; dismiss alerts · Add, replace and delete keys · Change providers, the roster, loops and connectors"
        assertEquals("Asks for: $plain", w.title)
        assertEquals("Ada's laptop asks for full access", w.heading)
        assertEquals("Signed in with Google; it has the everyday permissions. Approving also lets it: $plain.", w.detail)
        assertEquals(approval, w.scopes)
    }

    @Test fun eachProviderByItsName() {
        assertEquals("Ada's laptop signed in with GitHub", SignInAsk.of(ask("github"))!!.caption)
        assertEquals("Ada's laptop signed in with Cloudflare Access", SignInAsk.of(ask("cloudflare"))!!.caption)
    }

    @Test fun aScopeWithNoWordsIsSaidAsItIs() {
        assertEquals("Asks for: Add, replace and delete keys · some:new", SignInAsk.of(ask("google", listOf("vault:write", "some:new")))!!.title)
    }

    @Test fun aDeviceAskingToJoinIsNoSignInAsk() {
        assertNull(SignInAsk.of(ask(null)))
    }

    @Test fun approveIsOfferedOnlyWhereThisPhoneHoldsEveryScopeAsked() {
        assertTrue(SignInAsk.approvable(approval, approval + listOf("chat", "mind:read")))
        assertFalse(SignInAsk.approvable(approval, listOf("chat", "mind:read", "fleet:admin")))
        assertFalse(SignInAsk.approvable(approval, emptyList()))
        // (Not said yet: the node decides, and its refusal is shown in its words.)
        assertTrue(SignInAsk.approvable(approval, null))
    }
}
