package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What came of Ship it against the vectors' `ship` section (the PWA's lib/ship.ts), and its offer held once on this
 * phone. The speed agent's find (29 November 2026, inv's ce0b86a8): the app said nothing of what the node answered, and
 * offered Ship it again while one was under way and after a receipt that named no pull request (the node keeps the task
 * unshipped then), so a second tap would send the work twice.
 */
class ShipVectorsTest {
    private val ship = Fixture.vectors["ship"]!!

    @Test fun whatCameOfShipItIsThePwas() {
        val outcomes = ship["outcomes"].list
        assertEquals(5, outcomes.size)
        for (case in outcomes) {
            val answer = case["answer"]!!
            val at = answer["receipt"].string ?: "asked ${answer["asked"].string}"
            val got = Ship.outcome(answer)
            val want = case["shipped"]
            if (want == null || want == Json.Null) assertEquals(at, null, got.shipped)
            else assertEquals(at, Ship.Shipped(want["url"].string!!, want["pr"].int), got.shipped)
            assertEquals(at, case["said"].string, got.said)
        }
        val refused = ship["refused"].list
        assertTrue(refused.isNotEmpty())
        for (case in refused) assertEquals(case["said"].string, Ship.refused(case["message"].string!!))
    }

    @Test fun shipItIsOfferedOnceOnThisPhone() {
        val hold = Ship.Hold()
        assertTrue(hold.offered("task-a"))
        hold.underWay("task-a")
        assertFalse("under way", hold.offered("task-a"))
        hold.answered("task-a", sent = false)
        assertTrue("refused: nothing went", hold.offered("task-a"))
        hold.underWay("task-a")
        hold.answered("task-a", sent = true)
        assertFalse("answered", hold.offered("task-a"))
        assertTrue(hold.offered("task-b"))
        assertEquals(setOf("task-a"), hold.tasks.value)
    }
}
