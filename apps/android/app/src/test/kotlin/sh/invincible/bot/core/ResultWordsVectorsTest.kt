package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Test

/** What an agent said of its work, as its result (lib/result.ts), held to all 15 cases of the vectors' `results`. */
class ResultWordsVectorsTest {
    private val cases = Fixture.vectors["results"]!!.list

    @Test fun everyResultCaseMatchesVectors() {
        assertEquals(15, cases.size)
        for (c in cases) {
            val said = c["said"].string!!
            val got = ResultWords.of(said)
            val want = c["result"]!!
            assertEquals(said, want["headline"].string, got.headline)
            assertEquals(said, want["detail"].string, got.detail)
            assertEquals(said, want["rest"].string, got.rest)
            assertEquals("first: $said", c["first"].string, ResultWords.firstSentence(said))
            assertEquals("plain: $said", c["plain"].string, ResultWords.plainLine(said))
        }
    }
}
