package sh.invincible.bot.core

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/*
 * A run's timeline: the tasks one answer of your agent gave, as a bar for each agent over the run's own time, and the
 * run's events with their times (the PWA's lib/run-timeline.ts; the owner's mockups, as inspiration, 29 November 2026).
 * Opened from the card of the tasks it gave (GivenCard). Pure (no Android), held to the vectors' `runTimelines`
 * (RunTimelineVectorsTest). Nothing in it moves: work in hand runs to the moment it was drawn, and is drawn again as the
 * team moves on.
 */
object RunTimeline {
    enum class Tone(val wire: String) { PASSED("passed"), FAILED("failed"), WORK("work"), WAITING("waiting") }

    enum class EventTone(val wire: String) { NEUTRAL("neutral"), PASSED("passed"), FAILED("failed") }

    /** One agent's bar: where it begins and ends along the run, 0 to 1, and how long its run took ("42s") or how it
     * stands ("Working", "Queued"). Queued work is a mark where it was given. */
    data class Bar(
        val id: String,
        val assignee: String,
        val name: String,
        val avatar: Json?,
        val x0: Double,
        val x1: Double,
        val label: String,
        val tone: Tone,
    )

    /** One event: when, its time on the clock ("09:40:23"), whose, and what. */
    data class Event(val at: Long, val time: String, val who: String, val text: String, val tone: EventTone)

    data class Tick(val x: Double, val label: String)

    data class Timeline(
        val from: Long,
        val to: Long,
        /** The run's length in words ("6m 12s"). */
        val span: String,
        /** Five marks along it, at each quarter, saying the time since it began. */
        val ticks: List<Tick>,
        val bars: List<Bar>,
        val events: List<Event>,
    )

    /** A length of time as the timeline's marks say it: "0s", "15s", "1m 30s", "1h 30m". */
    fun spanWords(ms: Double): String {
        val s = floor(max(0.0, ms) / 1000).toLong()
        if (s < 60) return "${s}s"
        if (s < 3600) return if (s % 60 != 0L) "${s / 60}m ${s % 60}s" else "${s / 60}m"
        val m = (s / 60) % 60
        return if (m != 0L) "${s / 3600}h ${m}m" else "${s / 3600}h"
    }

    private fun inHand(status: String): Pair<String, Tone>? = when (status) {
        "running" -> "Working" to Tone.WORK
        "queued" -> "Queued" to Tone.WAITING
        "proposed" -> "Asks you" to Tone.WAITING
        else -> null
    }

    private val QUARTERS = listOf(0.0, 0.25, 0.5, 0.75, 1.0)

    fun of(ids: List<String>, tasks: List<TeamTask>, agents: List<Agent>, now: Long, zone: ZoneId = ZoneId.systemDefault()): Timeline {
        val given = ids.flatMap { id -> tasks.filter { it.id == id } }
        fun name(id: String) = agents.firstOrNull { it.id == id }?.name ?: id
        fun waits(task: TeamTask) = inHand(task.status)?.second == Tone.WAITING
        fun begun(task: TeamTask) = task.record?.startedAt ?: task.createdAt
        fun ended(task: TeamTask) = if (waits(task)) task.createdAt else task.record?.endedAt ?: if (task.status == "running") now else task.updatedAt
        val from = given.minOfOrNull { it.createdAt } ?: now
        val to = if (given.isEmpty()) now else max(from, given.maxOf { if (it.status == "running" || waits(it)) now else ended(it) })
        val span = max(1L, to - from)
        fun along(at: Long): Double = min(1.0, max(0.0, (at - from).toDouble() / span))
        val bars = given.map { task ->
            val hand = inHand(task.status)
            val passed = task.status == "done" && task.verified
            val start = if (hand?.second == Tone.WAITING) task.createdAt else begun(task)
            Bar(
                id = task.id,
                assignee = task.assignee,
                name = name(task.assignee),
                avatar = agents.firstOrNull { it.id == task.assignee }?.avatar,
                x0 = along(start),
                x1 = along(ended(task)),
                label = hand?.first ?: task.record?.let { spanWords((it.endedAt - it.startedAt).toDouble()) } ?: "",
                tone = hand?.second ?: if (passed) Tone.PASSED else Tone.FAILED,
            )
        }
        val events = ArrayList<Event>()
        for (task in given) {
            val who = name(task.assignee)
            events += Event(task.createdAt, "", who, "Given “${task.title}”", EventTone.NEUTRAL)
            task.record?.let { events += Event(it.startedAt, "", who, "Began", EventTone.NEUTRAL) }
            for (steer in task.steers) {
                val by = if (steer.by == "owner") "You" else "Your agent"
                events += Event(steer.at, "", who, "$by: ${steer.text.split("\n")[0].take(160)}", EventTone.NEUTRAL)
            }
            val record = task.record
            if (record != null && inHand(task.status) == null) {
                val passed = task.status == "done" && task.verified
                val word = Steps.verdict(task.status, task.verified, task.error, record, Steps.facts(record))?.word ?: if (passed) "Reviewed" else "Not verified"
                events += Event(record.endedAt, "", who, "Ended · $word", if (passed) EventTone.PASSED else EventTone.FAILED)
            }
        }
        // (A stable sort: at the same moment, in the order each task's own events came.)
        val clock = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(zone)
        val timed = events.sortedBy { it.at }.map { it.copy(time = clock.format(Instant.ofEpochMilli(it.at))) }
        return Timeline(from, to, spanWords((to - from).toDouble()), QUARTERS.map { Tick(it, spanWords(span * it)) }, bars, timed)
    }
}
