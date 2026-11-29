package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

    // The node's mark (core's TeamTaskShipped, the lead's word of 29 November 2026) in each shape a node keeps: none; one
    // from before (its address and number alone); a pull request's, marked; one sent with no pull request named (its
    // branch's address, pull false). What its line says, and whether Ship it is still offered for verified, kept work.
    @Test fun aTasksShippedMarkIsReadInEachShapeANodeKeeps() {
        val marks = ship["marks"].list
        assertEquals(4, marks.size)
        val kept = Json.parse(
            """{"id":"task-a","room":"r","assignee":"ada","title":"Units","status":"done","verified":true,
                "changes":{"artifact":"art_AAAAAAAAAAAAAAAAAAAAAA","files":2,"base":"0000000000000000000000000000000000000000"}}""",
        ) as Json.Obj
        for (case in marks) {
            val mark = case["shipped"]?.takeIf { it != Json.Null }
            val task = TeamTask.of(if (mark == null) kept else Json.Obj(kept.fields + ("shipped" to mark)))
            val at = mark?.text() ?: "none"
            val want = case["line"]?.takeIf { it != Json.Null }
            if (want == null) assertNull(at, Ship.line(task.shipped))
            else assertEquals(at, Ship.Line(want["text"].string!!, want["url"].string), Ship.line(task.shipped))
            assertEquals(at, case["offered"].bool, "ship" in TaskWords.actions(task))
        }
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
