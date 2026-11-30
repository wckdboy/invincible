package sh.invincible.bot.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.Reach
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.Snapshot

/**
 * The list that is home holds the card that says Invincible can't reach this phone when the app is closed exactly while
 * app.reach says so, once, at its top (the iPhone's and the web's), above your agent and every row; and each key once.
 * The red of 29 November 2026: step 6 (5bf3823d) took away the roster, the one place the card was drawn, and the list
 * drew it nowhere.
 */
class HomeItemsTest {
    private val now = 1_763_700_200_000
    private val rows = Roster.homeRows(
        Snapshot.of(
            Json.parse(
                """{"agents":[{"id":"ada","name":"Ada","role":"engineer","enabled":true,"createdAt":1763500000000}],
                    "rooms":[{"id":"r1","name":"Release room","direct":false,"members":["ada"],"createdAt":1763400000000,"updatedAt":1763450000000,"paused":false}],
                    "tasks":[],"deliveries":[]}""",
            ),
        ),
        emptyList(),
        now,
    )
    private val keys = rows.map { it.key }

    @Test fun theCardIsAtTheTopExactlyWhileThisPhoneCantBeReachedAndOnce() {
        for (step in listOf(Reach.Step.TURN_ON, Reach.Step.SETTINGS)) {
            val items = HomeItem.of(AppModel.ReachCard(step, null, false), rows)
            assertEquals("$step", listOf("reach", "primary") + keys, items.map { it.key })
            assertEquals("$step", 1, items.count { it == HomeItem.Reach })
        }
        // (Lost, or turned off elsewhere: the same card, its words its own.)
        assertEquals(listOf("reach", "primary") + keys, HomeItem.of(AppModel.ReachCard(Reach.Step.TURN_ON, "Its push service stopped taking them.", true), rows).map { it.key })
    }

    @Test fun reachedOrPutAwayTheListHoldsNoCard() {
        assertEquals(listOf("primary") + keys, HomeItem.of(null, rows).map { it.key })
        assertEquals(listOf("primary"), HomeItem.of(null, emptyList()).map { it.key })
    }

    @Test fun everyKeyOnce() {
        assertEquals(listOf("person:ada", "room:r1"), keys.sorted())
        val all = HomeItem.of(AppModel.ReachCard(Reach.Step.TURN_ON, null, false), rows).map { it.key }
        assertEquals(all.size, all.toSet().size)
    }

    /** The card that comes above the list shows where the list was at its top, and leaves one you scrolled where it is. */
    @Test fun theCardShowsWhereTheListWasAtItsTopBeforeIt() {
        val top = ListTop()
        assertFalse("come back to with its card: it stays where it was", top.held)
        top.seen(0, 0)
        assertTrue("as it opens", top.held)
        top.seen(0, 12)
        assertFalse("scrolled a little", top.held)
        top.seen(3, 0)
        assertFalse("scrolled a row or more", top.held)
        top.seen(0, 0)
        assertTrue("back at its top", top.held)
    }
}
