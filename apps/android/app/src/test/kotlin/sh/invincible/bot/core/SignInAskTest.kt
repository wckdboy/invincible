package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * A signed-in device's ask (SignInAsk) held to core's sign-in-ask.ts through the vectors' signInAsks: the providers' names,
 * every scope's words in their order, and each case's ask (null for a device asking to join), whether this phone may
 * approve it included.
 */
class SignInAskTest {
    private val v = Fixture.vectors["signInAsks"]!!

    @Test fun providersAreCores() {
        assertEquals(v["providers"].fields.map { (k, w) -> k to w.string }.toMap(), SignInAsk.PROVIDER)
    }

    @Test fun scopeWordsAreCoresInTheirOrder() {
        assertEquals(v["scopeWords"].list.map { it["scope"].string!! to it["label"].string!! }, SignInAsk.SCOPE_WORDS)
    }

    @Test fun eachAskIsCores() {
        val cases = v["cases"].list
        assertEquals(5, cases.size)
        for (c in cases) {
            val h = c["holds"]
            val holds = if (h == null || h == Json.Null) null else h.list.map { it.string!! }
            val got = SignInAsk.of(c["row"]!!, holds)
            val want = c["ask"]
            val at = c["row"]!!.canonical()
            if (want == null || want == Json.Null) {
                assertEquals(at, null, got)
                continue
            }
            assertEquals(
                at,
                SignInAsk.Ask(
                    line = want["line"].string!!,
                    title = want["title"].string!!,
                    asksFor = want["asksFor"].list.map { it.string!! },
                    asks = want["asks"].string!!,
                    approving = want["approving"].string!!,
                    codeLine = want["codeLine"].string!!,
                    mayApprove = want["mayApprove"].bool!!,
                ),
                got,
            )
        }
    }
}
