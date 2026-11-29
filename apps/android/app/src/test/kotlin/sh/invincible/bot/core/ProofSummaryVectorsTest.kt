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
}
