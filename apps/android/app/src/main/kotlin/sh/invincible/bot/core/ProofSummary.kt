package sh.invincible.bot.core

import java.util.Locale
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToLong

/*
 * A task's proof, summarised (the PWA's lib/proof.ts; the owner's mockups as inspiration, 29 November 2026: "the proof
 * speaks first"): what a phone's proof sheet and a tablet's panel open on. Pure (no Android), held to the PWA's own
 * words and fields by the vectors' `proofSummaries` section (ProofSummaryVectorsTest).
 */

data class ProofSummary(
    val headline: String,
    val passed: Boolean?,
    val by: String?,
    val line: String,
    val where: String?,
    val segments: List<Steps.GateState>,
    val done: Int,
    val of: Int,
    val checks: List<Check>,
    val caveats: List<String>,
    val files: Files?,
    val shipped: Ship.Line?,
    val next: Next?,
) {
    enum class Kind(val wire: String) { GATE("gate"), REVIEW("review") }

    enum class Next(val wire: String) { SHIP("ship"), AGAIN("again"), RESUME("resume"), APPROVE("approve"), SHIPPED("shipped") }

    data class Check(val kind: Kind, val title: String, val facts: String, val word: String, val state: Steps.GateState)

    data class Files(val files: Int, val added: Int?, val removed: Int?)

    companion object {
        private val REVIEWER_LINE = mapOf(
            "passed" to "reviewer passed it",
            "sent back" to "reviewer sent it back",
            "reading" to "reviewer is reading it",
            "waits" to "reviewer waits for the gates",
            "none" to "reviewer not reached",
        )
        private val REVIEW_STATE = mapOf(
            "passed" to Steps.GateState.PASSED,
            "sent back" to Steps.GateState.FAILED,
            "reading" to Steps.GateState.RUNNING,
            "waits" to Steps.GateState.WAITING,
            "none" to Steps.GateState.WAITING,
        )
        private val REVIEW_WORD = mapOf(
            "passed" to "Passed",
            "sent back" to "Sent back",
            "reading" to "Reading",
            "waits" to "Waits",
            "none" to "Not reached",
        )

        private fun inHand(status: String): Boolean = status == "proposed" || status == "queued" || status == "running"

        /** JavaScript's Math.round: half up, matching lib/time.ts duration(). */
        private fun jsRound(x: Double): Long = floor(x + 0.5).let { if (it - x > 0.5) it - 1 else it }.roundToLong()

        /** A duration as lib/time.ts duration() formats it: "340 ms", "1.2 s", "10 s", "2 min 5 s", "1 h 3 min". */
        internal fun duration(ms: Long): String {
            val min = 60_000L
            val hour = 3_600_000L
            if (ms < 1_000L) return "${max(0L, ms)} ms"
            if (ms < min) {
                return if (ms < 10_000L) String.format(Locale.ROOT, "%.1f s", ms / 1000.0)
                else "${jsRound(ms / 1000.0)} s"
            }
            if (ms < hour) {
                val s = jsRound((ms % min) / 1000.0)
                return if (s > 0) "${ms / min} min $s s" else "${ms / min} min"
            }
            val m = jsRound((ms % hour) / min.toDouble())
            return if (m > 0) "${ms / hour} h $m min" else "${ms / hour} h"
        }

        /** What the verdict rests on (lib/steps.ts proofSeal). */
        internal data class Seal(val word: String, val by: String, val passed: Boolean)

        internal fun proofSeal(task: TeamTask, facts: Steps.Facts?, why: String): Seal? {
            val verdict = Steps.verdict(task.status, task.verified, task.error, task.record, facts) ?: return null
            if (verdict.verdict == Steps.Verdict.PROVEN) {
                return Seal(verdict.word, "a gate that failed before the work passes now, and a reviewer that didn't write it passed it", true)
            }
            if (verdict.verdict == Steps.Verdict.REVIEWED) {
                return Seal(verdict.word, "its reviewer passed it; what its gates can't show is said below", true)
            }
            val rest = if (why.isNotEmpty()) TaskWords.because(why, verdict.word) ?: "" else "its gates or the review did not pass"
            return Seal(verdict.word, rest, false)
        }

        /** A task's one prominent answer (lib/task-card.ts taskAnswers().prominent). */
        internal fun prominentAnswer(task: TeamTask): Next? = when (task.status) {
            "proposed" -> Next.APPROVE
            "queued", "running" -> null
            "done" -> if (!task.verified) Next.AGAIN else if (task.changes != null && task.fix == null && task.shipped == null) Next.SHIP else null
            "failed" -> Next.AGAIN
            "stopped", "interrupted" -> Next.RESUME
            else -> null
        }

        /** What a task's details say under its summary (the iPad's detailsSay). */
        data class DetailsSay(val cost: Boolean, val ship: Boolean)

        /**
         * What a task's details say under its summary, each thing once: its cost is the summary's, and so is where its work
         * went, or that it is there to ship ([offered]: the summary has Ship it… to press); the rest of where its work goes
         * ("Nothing to ship: no repository", "Onto fix/dates when verified") is the details' alone. Without the summary, both
         * are the details'.
         */
        fun detailsSay(task: TeamTask, summarised: Boolean, offered: Boolean = true): DetailsSay {
            if (!summarised) return DetailsSay(cost = true, ship = true)
            val said = task.shipped != null || (offered && prominentAnswer(task) == Next.SHIP)
            return DetailsSay(cost = false, ship = !said)
        }

        /** An ended task's answers as its thread's line has them (Ship it… only where it isn't under way: [held]). */
        fun lineAnswers(task: TeamTask, held: Boolean): List<Next> {
            val can = TaskWords.actions(task)
            return listOfNotNull(
                Next.SHIP.takeIf { "ship" in can && !held },
                Next.RESUME.takeIf { "resume" in can },
                Next.AGAIN.takeIf { "again" in can || (task.status == "done" && task.verified) },
            )
        }

        /** Of those, the ones its summary has no button for (it has the one, in the ink): beside the thread, where the line has
         * none, they are at the details' foot. */
        fun restAnswers(task: TeamTask, held: Boolean): List<Next> = lineAnswers(task, held) - listOfNotNull(prominentAnswer(task)).toSet()

        fun of(task: TeamTask, proof: Steps.Proof, where: String? = null, files: Files? = null): ProofSummary {
            val running = task.status == "running"
            fun gateWord(state: Steps.GateState): String = when (state) {
                Steps.GateState.PASSED -> "Passed"
                Steps.GateState.FAILED -> "Failed"
                Steps.GateState.RUNNING -> "Running"
                Steps.GateState.WAITING -> if (running) "Next" else "Not run"
            }
            val checks = ArrayList<Check>(proof.gates.size + 1)
            for (gate in proof.gates) {
                val facts = if (gate.exit != null) {
                    listOfNotNull(
                        "exit ${gate.exit}",
                        gate.ms?.takeIf { it >= 1L }?.let(::duration),
                        gate.said.takeIf { it.isNotEmpty() },
                    ).joinToString(" · ")
                } else ""
                checks += Check(Kind.GATE, gate.command, facts, gateWord(gate.state), gate.state)
            }
            val notes = proof.review?.notes?.split("\n")?.firstOrNull { JsText.trim(it).isNotEmpty() }?.let(JsText::trim)?.take(200) ?: ""
            checks += Check(
                Kind.REVIEW,
                "Independent review",
                listOfNotNull(
                    if (proof.sameModel) "by the same model that did the work" else null,
                    if (notes.isNotEmpty()) "“$notes”" else null,
                ).joinToString(" · "),
                REVIEW_WORD[proof.reviewer] ?: "Not reached",
                REVIEW_STATE[proof.reviewer] ?: Steps.GateState.WAITING,
            )

            val verified = task.status == "done" && task.verified
            val seal = if (inHand(task.status)) null else proofSeal(task, Steps.facts(task.record) ?: Steps.facts(proof), TaskWords.end(task)?.why ?: "")
            val headline = seal?.word ?: when {
                proof.reviewer == "reading" -> "The reviewer is reading it"
                proof.gates.any { it.state == Steps.GateState.RUNNING } -> "Running its gates"
                else -> "Not checked yet"
            }
            val caveats = listOfNotNull(
                if (proof.provesNothing) {
                    if (verified) "Each gate passed before the work too, so none shows it was done: the reviewer decided alone."
                    else "Each gate passes before any work, so none can show this work was done."
                } else null,
                if (proof.gates.isEmpty() && verified) "No commands were given to prove it: the reviewer decided alone." else null,
            )
            val counted = if (proof.gates.isNotEmpty()) "${proof.passed} of ${proof.gates.size} ${if (proof.gates.size == 1) "gate" else "gates"} passed" else "No gates"
            val answer = prominentAnswer(task)
            return ProofSummary(
                headline = headline,
                passed = seal?.passed,
                by = seal?.by?.takeIf { it.isNotEmpty() },
                line = "$counted · ${REVIEWER_LINE[proof.reviewer] ?: proof.reviewer}",
                where = where,
                segments = checks.map { it.state },
                done = checks.count { it.state == Steps.GateState.PASSED },
                of = checks.size,
                checks = checks,
                caveats = caveats,
                files = files ?: task.changes?.let { Files(it.files, null, null) },
                shipped = Ship.line(task.shipped),
                next = if (task.shipped != null) Next.SHIPPED else answer,
            )
        }
    }
}
