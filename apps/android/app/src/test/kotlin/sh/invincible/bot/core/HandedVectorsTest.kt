package sh.invincible.bot.core

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A task another node handed over, as the vectors' `handoffs` say it (core's handoff-words.ts, which the web reads): where
 * it stands with you, its thread's head, the words over its answers, who asks, and its row in the list.
 */
class HandedVectorsTest {
    private val v = Fixture.vectors["handoffs"]!!

    @Test fun aNodeThatHandedATaskOverIsToldFromWhoeverElseGaveOne() {
        val cases = v["from"].list
        Fixture.some(cases)
        for (c in cases) assertEquals(c["by"].string, c["from"].string, Handed.from(c["by"].string))
        assertEquals(null, Handed.from(null))
    }

    @Test fun whereItStandsAndItsThreadsHeadAreTheVectors() {
        val cases = v["cases"].list
        Fixture.some(cases)
        for (c in cases) {
            val at = "${c["name"].string}, ${c["node"].string}"
            val task = TeamTask.of(c["task"]!!)
            assertEquals(at, c["state"].string, Handed.state(task)?.wire)
            assertEquals(at, c["dispatch"].string, Handed.dispatch(task, c["agent"].string!!, c["node"].string))
            // (At the thread's head, that one; and every other task's own words, as they were.)
            val head = TaskWords.dispatch(task, c["agent"].string!!, c["node"].string, proposer = "Bea", nameOf = { it })
            if (c["dispatch"].string != null) assertEquals(at, c["dispatch"].string, head) else assertFalse(head, head.contains("handed"))
        }
        // (Named as your fleet names its nodes, whether it proposed it or not.)
        val nodes = mapOf("n_" + "c".repeat(43) to "rack", "n_" + "b".repeat(43) to "laptop")
        for (c in cases) assertEquals(c["name"].string, if (c["state"].string == null) null else "laptop", Handed.node(TeamTask.of(c["task"]!!), nodes))
        assertEquals(null, Handed.node(TeamTask.of(cases.first()["task"]!!), emptyMap()))
        assertEquals(null, Handed.node(TeamTask.of(cases.first()["task"]!!), null))
    }

    @Test fun everyOtherTasksHeadIsAsItWas() {
        fun head(vararg fields: Pair<String, Any?>) = TaskWords.dispatch(TeamTask.of(Json.obj(*fields)), "Ada", null, proposer = "Bea", nameOf = { it })
        assertEquals("Bea proposes it: it starts when you approve it", head("proposedBy" to "bea", "status" to "proposed"))
        assertEquals("Bea proposed it, and it was approved", head("proposedBy" to "bea", "status" to "running"))
        assertEquals("Invincible gave it to the agents, and Ada took it as best suited", head("givenBy" to "primary", "status" to "running"))
        assertEquals("You gave it to the agents, and Ada took it as best suited", head("givenBy" to "owner", "status" to "running"))
        assertEquals("Given to Ada by name", head("status" to "running"))
    }

    @Test fun whatWaitsForYouIsAskedByItsNode() {
        val task = TeamTask.of(v["cases"].list.first { it["state"].string == "waits" }["task"]!!)
        val own = TeamTask.of(Json.obj("status" to "proposed", "proposedBy" to "ada"))
        val cases = v["waits"].list
        Fixture.some(cases)
        for (c in cases) {
            val (node, agent) = c["node"].string to c["agent"].string!!
            assertEquals(c["ask"].string, TaskWords.ask(task, agent, node, proposer = null, nameOf = { it }))
            assertEquals(c["who"].string, TaskWords.asker(task, agent, node, nameOf = { it }))
            assertEquals(c["row"].string, Handed.row(c["titled"].string!!, node))
        }
        assertEquals("Ada proposes this. Nothing runs until you approve it.", TaskWords.ask(own, "Ada", null, proposer = null, nameOf = { it }))
        assertEquals("Bea proposes this. Nothing runs until you approve it.", TaskWords.ask(own, "Ada", null, proposer = "Bea", nameOf = { it }))
        assertEquals("Ada proposes", TaskWords.asker(own, "Ada", "laptop", nameOf = { it }))
    }

    @Test fun itsRowInTheListNamesItsNodeAndNeverItsId() {
        val cases = v["rows"].list
        Fixture.some(cases)
        for (c in cases) {
            val s = Snapshot.of(c["snapshot"]!!)
            val nodes = c["nodes"].fields.mapValues { it.value.string!! }
            for (rows in listOf(Roster.rows(s, emptyList(), 0, nodes), Roster.homeRows(s, emptyList(), 0, nodes).map { it.row })) {
                val got = rows.filter { it.needs }.sortedBy { it.kind }.map { listOf(it.id, it.kind, it.line, it.plain) }
                assertEquals(c["name"].string, c["rows"].list.sortedBy { it["kind"].string }.map { listOf(it["id"].string, it["kind"].string, it["line"].string, it["plain"].string) }, got)
            }
        }
        assertTrue(cases.any { c -> c["rows"].list.any { it["line"].string!!.startsWith("laptop hands over") } })
    }

    @Test fun noScreenNamesWhoeverProposedItByTheirIdAlone() {
        val screens = File("src/main/kotlin/sh/invincible/bot/ui").listFiles()!!.associate { it.name to it.readText() }
        // (The three that say who asks take it from here.)
        assertTrue(screens.getValue("TaskScreen.kt").contains("TaskWords.dispatch("))
        assertTrue(screens.getValue("TaskScreen.kt").contains("TaskWords.ask("))
        assertTrue(screens.getValue("Needs.kt").contains("TaskWords.asker("))
        val written = screens.flatMap { (file, text) -> text.lines().filter { Regex("proposes( this| it|\")").containsMatchIn(it) }.map { "$file: ${it.trim()}" } }
        assertEquals(emptyList<String>(), written)
    }
}
