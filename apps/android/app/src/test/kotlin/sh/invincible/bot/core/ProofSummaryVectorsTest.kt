package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * A task's proof, summarised (the PWA's lib/proof.ts), against the vectors' `proofSummaries` section: all twelve cases
 * (proven, passed before the work, failed gate 2, running a gate, reviewer reading, not checked yet, no gates, sent
 * back, same model reviewed, shipped, stopped, sent as a branch), byte for byte.
 */
class ProofSummaryVectorsTest {
    private val cases = Fixture.vectors["proofSummaries"]!!.list

    private fun trail(lines: List<Json>): List<TrailEntry> {
        val base = 1_764_000_000_000L
        return lines.mapIndexed { i, line -> TrailEntry(i + 1L, base + i * 10_000L, line.string!!) }
    }

    private fun checkJson(c: ProofSummary.Check): Json = Json.Obj(
        linkedMapOf(
            "kind" to Json.of(c.kind.wire),
            "title" to Json.of(c.title),
            "facts" to Json.of(c.facts),
            "word" to Json.of(c.word),
            "state" to Json.of(c.state.wire),
        ),
    )

    private fun summaryJson(s: ProofSummary): Json = Json.Obj(
        linkedMapOf(
            "headline" to Json.of(s.headline),
            "passed" to Json.of(s.passed),
            "by" to Json.of(s.by),
            "line" to Json.of(s.line),
            "where" to Json.of(s.where),
            "segments" to Json.Arr(s.segments.map { Json.of(it.wire) }),
            "done" to Json.of(s.done),
            "of" to Json.of(s.of),
            "checks" to Json.Arr(s.checks.map(::checkJson)),
            "caveats" to Json.Arr(s.caveats.map(Json::of)),
            "files" to (s.files?.let { f ->
                Json.Obj(linkedMapOf("files" to Json.of(f.files), "added" to Json.of(f.added), "removed" to Json.of(f.removed)))
            } ?: Json.Null),
            "shipped" to (s.shipped?.let { sh ->
                Json.Obj(linkedMapOf("text" to Json.of(sh.text), "url" to Json.of(sh.url)))
            } ?: Json.Null),
            "next" to Json.of(s.next?.wire),
        ),
    )

    @Test fun everyProofSummaryCaseMatchesVectors() {
        assertEquals(12, cases.size)
        for (c in cases) {
            val name = c["name"].string!!
            val task = TeamTask.of(c["task"]!!)
            val entries = trail(c["lines"].list)
            val proof = Steps.proofOf(task.status, task.gates, entries)
            val known = c["known"]
            val where = known["where"].string
            val files = (known["files"] as? Json.Obj)?.let { f ->
                ProofSummary.Files(f["files"].int!!, f["added"].int, f["removed"].int)
            }
            val got = ProofSummary.of(task, proof, where = where, files = files)
            assertEquals(name, c["summary"]!!.canonical(), summaryJson(got).canonical())
        }
    }

    /**
     * A tablet's details say each thing once (the iPad's detailsSay, its test's cases): with the summary over them, its cost
     * and where its work went (or that there is work to ship) are the summary's alone; what the summary never says stays theirs.
     */
    @Test fun detailsSayWhatTheirSummaryDoesnt() {
        fun task(status: String, verified: Boolean = false, vararg more: Pair<String, Json>) =
            TeamTask.of(Json.Obj(linkedMapOf("status" to Json.of(status), "verified" to Json.of(verified), *more)))
        val changes = "changes" to Json.obj("files" to 2, "artifact" to "a")
        val toShip = task("done", true, changes)
        val cases = listOf(
            Triple("shipped", task("done", true, changes, "shipped" to Json.obj("url" to "https://github.com/o/r/pull/1", "pr" to 1)), false),
            Triple("to ship", toShip, false),
            Triple("a fix, onto its own branch", task("done", true, changes, "fix" to Json.obj("branch" to "fix/dates")), true),
            Triple("nothing kept", task("done", true), true),
            Triple("failed", task("failed"), true),
        )
        for ((name, one, ship) in cases) {
            assertEquals(name, ProofSummary.Companion.DetailsSay(cost = false, ship = ship), ProofSummary.detailsSay(one, summarised = true))
            assertEquals("$name, alone", ProofSummary.Companion.DetailsSay(cost = true, ship = true), ProofSummary.detailsSay(one, summarised = false))
        }
        // (Not offered there, its ship under way: the details still say it.)
        assertEquals(ProofSummary.Companion.DetailsSay(cost = false, ship = true), ProofSummary.detailsSay(toShip, summarised = true, offered = false))
    }
}
