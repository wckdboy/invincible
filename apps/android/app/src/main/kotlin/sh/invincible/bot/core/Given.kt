package sh.invincible.bot.core

/*
 * The tasks your agent gave the agents from a chat, as one compact card under the answer that gave them (the PWA's
 * lib/given.ts; the owner's mockups as inspiration, 29 November 2026: "delegation reads as one card"): each agent's
 * face and name, what it did in a line, and how long it took, or how it stands while in hand. Pure (no Android), held
 * to the vectors' `given` section (GivenVectorsTest).
 */

/** A task a chat gave, and when (from POST /api/conversations/get and /api/conversations/underway). */
data class GivenTask(val task: String, val at: Long)

object Given {
    /** How far a device's clock may be from its node's: an answer begun this much after a task was given still gave it. */
    const val SKEW_MS = 30_000L

    enum class Tone(val wire: String) { PASSED("passed"), FAILED("failed"), WORK("work"), WAITING("waiting") }

    data class Turn(val id: Int, val role: String, val startedAt: Long, val endedAt: Long? = null)

    data class Row(
        val id: String,
        val assignee: String,
        val name: String,
        val avatar: Json?,
        val shipped: String?,
        val line: String,
        val end: String,
        val tone: Tone,
        val verdict: String?,
    )

    /**
     * Which answer gave each task: the latest answer whose own time holds the moment it was given, else the latest one
     * begun before it (allowing SKEW_MS for this device's clock). Tasks given before the chat's turns are left out.
     */
    fun toTurns(turns: List<Turn>, given: List<GivenTask>): Map<Int, List<String>> {
        val answers = turns.filter { it.role == "assistant" }
        val placed = LinkedHashMap<Int, MutableList<String>>()
        for (one in given.sortedBy { it.at }) {
            val within = answers.lastOrNull { t -> t.startedAt <= one.at && one.at <= (t.endedAt ?: Long.MAX_VALUE) }
            val target = within ?: answers.lastOrNull { t -> t.startedAt <= one.at + SKEW_MS } ?: continue
            placed.getOrPut(target.id) { ArrayList() }.add(one.task)
        }
        return placed
    }

    private fun inHand(status: String): Pair<String, Tone>? = when (status) {
        "running" -> "Working" to Tone.WORK
        "queued" -> "Queued" to Tone.WAITING
        "proposed" -> "Asks you" to Tone.WAITING
        else -> null
    }

    /** The card's rows: each task still in the team, in the order given. */
    fun rows(
        ids: List<String>,
        tasks: List<TeamTask>,
        agents: List<Agent>,
        removed: List<Pair<String, String>> = emptyList(),
    ): List<Row> = ids.mapNotNull { id ->
        val task = tasks.firstOrNull { it.id == id } ?: return@mapNotNull null
        val agent = agents.firstOrNull { it.id == task.assignee }
        val name = agent?.name ?: removed.firstOrNull { it.first == task.assignee }?.second ?: task.assignee
        val shipped = Ship.line(task.shipped)?.text
        val hand = inHand(task.status)
        if (hand != null) {
            return@mapNotNull Row(id, task.assignee, name, agent?.avatar, shipped, task.title, hand.first, hand.second, null)
        }
        val said = TaskWords.end(task)?.said
        val passed = task.status == "done" && task.verified
        val verdict = when {
            passed -> null
            task.status == "interrupted" -> "Cut off"
            else -> Steps.verdict(task.status, task.verified, task.error, task.record, Steps.facts(task.record))?.word ?: "Not verified"
        }
        val ran = task.record?.let { it.endedAt - it.startedAt }
        val line = if (!said.isNullOrEmpty()) ResultWords.firstSentence(said) else task.title
        val end = if (ran != null && ran >= 500L) Steps.workedFor(ran) else ""
        val tone = when {
            passed -> Tone.PASSED
            task.status == "interrupted" -> Tone.WAITING
            else -> Tone.FAILED
        }
        Row(id, task.assignee, name, agent?.avatar, shipped, line, end, tone, verdict)
    }

    /** Whether a row offers Stop: its task in hand (queued or at work), on a device that [may] stop it. */
    fun stops(task: TeamTask?, may: Boolean): Boolean = may && task != null && "stop" in TaskWords.actions(task)

    /** The card's head: how many tasks it gave, and how they stand ("Gave 3 tasks · 1 done · 2 in hand"). */
    fun head(tones: List<Tone>): String {
        val n = tones.size
        val done = tones.count { it == Tone.PASSED }
        val failed = tones.count { it == Tone.FAILED }
        val hand = n - done - failed
        val gave = "Gave $n ${if (n == 1) "task" else "tasks"}"
        if (done == n) return "$gave · ${if (n == 1) "done" else "all done"}"
        return listOfNotNull(
            gave,
            if (done > 0) "$done done" else null,
            if (hand > 0) "$hand in hand" else null,
            if (failed > 0) "$failed didn't pass" else null,
        ).joinToString(" · ")
    }

    fun parseList(j: Json?): List<GivenTask> = j.list.mapNotNull { item ->
        val task = item["task"].string ?: return@mapNotNull null
        val at = item["at"].long ?: return@mapNotNull null
        GivenTask(task, at)
    }
}
