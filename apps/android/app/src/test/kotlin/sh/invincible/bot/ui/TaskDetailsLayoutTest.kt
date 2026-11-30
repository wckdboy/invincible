package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.core.Agent
import sh.invincible.bot.core.Fixture
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.ProofSummary
import sh.invincible.bot.core.Steps
import sh.invincible.bot.core.TeamTask
import sh.invincible.bot.core.TrailEntry
import sh.invincible.bot.core.get
import sh.invincible.bot.core.list
import sh.invincible.bot.core.string

/**
 * A task's details beside its thread on a tablet, measured: its proof's summary first, once it has ended (the iPad's), then
 * what the summary doesn't say, in the details' own width, at every text size: nothing over anything, nothing past the edge,
 * and each thing once. The tasks are the vectors' own (`proofSummaries`).
 */
class TaskDetailsLayoutTest {
    private class Case(val name: String, val task: TeamTask, val proof: Steps.Proof, val where: String?)

    private val ended = Fixture.vectors["proofSummaries"]!!.list.map { c ->
        val task = TeamTask.of(c["task"]!!)
        val entries = c["lines"].list.mapIndexed { i, line -> TrailEntry(i + 1L, 1_764_000_000_000L + i * 10_000L, line.string!!) }
        Case(c["name"].string!!, task, Steps.proofOf(task.status, task.gates, entries), c["known"]["where"].string)
    }.filter { it.task.status == "done" || it.task.status == "failed" }

    private val changes = Json.obj(
        "files" to Json.Arr(listOf("apps/site/src/pages/index.astro", "packages/core/src/proof.ts", "a.md").mapIndexed { i, path -> Json.obj("path" to path, "added" to 12 + i, "removed" to i) }),
        "diff" to "+one\n-two",
    )
    private val agent = Agent("cole", "Cole", "", "", true, 0, 0, null, null, workspace = Json.obj("id" to "vm-1", "node" to "node-1"), repository = "https://example.test/o/r")

    private fun beside(c: Case, fontScale: Float, summarised: Boolean = true, held: Boolean = false) = LayoutProbe(1000, fontScale) {
        Column(Modifier.width(Space.details)) {
            if (summarised) ProofSummaryBeside(c.task, c.proof, changes, held, emptyMap(), c.where, {}, {}, {}, {})
            Details(c.task, "Cole", c.proof, changes, emptyMap(), agent, dependents = listOf(c.task), direct = true, summarised = summarised, held = held, rest = if (summarised) ProofSummary.restAnswers(c.task, held) else emptyList(), resume = {}, again = {}, go = {})
        }
    }

    @Test fun theSummaryAndWhatItDoesntSayFitBesideTheThreadAtEveryTextSize() {
        assertTrue("$ended", ended.size >= 8)
        for (c in ended) for (fontScale in listOf(1f, 1.15f, 1.3f, 1.5f, 1.75f, 2f)) {
            val probe = beside(c, fontScale)
            assertEquals("${c.name}, text $fontScale", emptyList<String>(), probe.overlaps)
            assertEquals("${c.name}, text $fontScale: broken", emptyList<String>(), probe.broken)
            // (The checks' own words are whole: each is why the work is proven or not.)
            val checks = ProofSummary.of(c.task, c.proof).checks.flatMap { listOf(it.title, it.facts) }.toSet()
            assertEquals("${c.name}, text $fontScale: cut", emptyList<String>(), probe.words.filter { it.cut && it.words in checks }.map { "$it" })
            for (w in probe.words) assertTrue("${c.name}, text $fontScale: $w is past the edge", w.at.left >= 0 && w.at.right <= 320)
        }
    }

    @Test fun eachThingIsSaidOnceBesideItsSummary() {
        for (c in ended) {
            val words = beside(c, 1f).words.map { it.words!! }
            val summary = ProofSummary.of(c.task, c.proof, where = c.where, files = changedFilesOf(changes))
            assertEquals("${c.name}: the summary is first", listOf("PROOF", summary.headline), words.take(2))
            assertEquals("${c.name}: its cost, its gates and its reviewer are the summary's: $words", emptyList<String>(), words.filter { it == "THIS TASK" || it.startsWith("Gates ·") || it == "No gates" || it.startsWith("Reviewer ") })
            for (check in summary.checks) assertEquals("${c.name}: ${check.title}", summary.checks.count { it.title == check.title }, words.count { it == check.title })
            assertEquals("${c.name}: whether it is there to ship, or where it went", 1, words.count { it == "Ship it…" || it == "Ready to ship" || it == summary.shipped?.text || it.startsWith("Nothing to ship") || it.startsWith("Ship it when") })
            assertTrue("${c.name}: what waits on it and its agent's page are the details': $words", words.any { "waits on it" in it } && "Cole's page" in words)
            val alone = beside(c, 1f, summarised = false).words.map { it.words!! }
            assertTrue("${c.name}, alone: $alone", "THIS TASK" in alone && "PROOF" !in alone && alone.any { it.startsWith("Reviewer ") })
        }
    }

    /** At work, its gates and its reviewer are the details': neither runs into the other, nor breaks a word of it. */
    @Test fun whileItWorksItsGatesAndItsReviewerAreSaidApart() {
        val running = Fixture.vectors["proofSummaries"]!!.list.filter { it["task"]["status"].string == "running" }
        assertEquals(3, running.size)
        for (c in running) for (fontScale in listOf(1f, 1.3f, 1.75f, 2f)) {
            val task = TeamTask.of(c["task"]!!)
            val proof = Steps.proofOf(task.status, task.gates, c["lines"].list.mapIndexed { i, line -> TrailEntry(i + 1L, 1_764_000_000_000L + i * 10_000L, line.string!!) })
            val words = LayoutProbe(1000, fontScale) { Column(Modifier.width(Space.details)) { Details(task, "Cole", proof, null, emptyMap(), agent, emptyList(), direct = true, summarised = false, held = false, rest = emptyList(), resume = {}, again = {}, go = {}) } }.let { probe ->
                assertEquals("${c["name"].string}, text $fontScale", emptyList<String>(), probe.overlaps + probe.broken)
                probe.words
            }
            val gates = words.single { it.words!!.startsWith("Gates ·") || it.words == "No gates" }.at
            val reviewer = words.single { it.words!!.startsWith("Reviewer ") }.at
            assertTrue("${c["name"].string}, text $fontScale: $gates and $reviewer", reviewer.top >= gates.bottom || reviewer.left - gates.right >= 8)
        }
    }

    /** What its line would offer is all there beside it, each once: the summary's one, and the rest at the details' foot. */
    @Test fun everyAnswerIsReachableBesideTheThread() {
        val names = mapOf(ProofSummary.Next.SHIP to "Ship it…", ProofSummary.Next.RESUME to "Resume", ProofSummary.Next.AGAIN to "Give again…")
        for (c in ended) for (held in listOf(false, true)) {
            val words = beside(c, 1f, held = held).words
            val line = ProofSummary.lineAnswers(c.task, held)
            assertEquals("${c.name}, held $held", line.map { names[it] }.toSet(), words.map { it.words }.filter { it in names.values }.toSet())
            for (answer in line) assertEquals("${c.name}, held $held: ${names[answer]}", 1, words.count { it.words == names[answer] })
            val rest = ProofSummary.restAnswers(c.task, held)
            for (answer in rest) assertEquals("${c.name}: at the foot, under all else", words.maxOf { it.at.bottom }, words.single { it.words == names[answer] }.at.bottom)
        }
        assertTrue("one that failed can be resumed, beside its Give again…", ended.filter { it.task.status == "failed" }.all { ProofSummary.restAnswers(it.task, false) == listOf(ProofSummary.Next.RESUME) })
        assertTrue("proven work can be given again, beside its Ship it…", ended.filter { it.task.verified }.all { ProofSummary.restAnswers(it.task, false) == listOf(ProofSummary.Next.AGAIN) })
    }

    /** Its ship under way, the summary doesn't offer it: the details say it is there. */
    @Test fun aShipUnderWayIsNotOfferedBeside() {
        val words = beside(ended.first { it.name == "proven" }, 1f, held = true).words.map { it.words!! }
        assertTrue("$words", "Ready to ship" in words && "Ship it…" !in words)
    }

    /** The thread's line of it says no answers while the summary is beside it, so the page has one in the ink. */
    @Test fun itsLineHasNoAnswersWhileItsSummaryIsBeside() {
        for (c in ended) {
            val words = LayoutProbe(600) { ProofStrip(c.task, c.proof, changes, held = false, onOpen = {}, ship = {}, again = {}, resume = {}, showActions = false) }.words.map { it.words!! }
            assertEquals(c.name, 1, words.size)
        }
    }
}
