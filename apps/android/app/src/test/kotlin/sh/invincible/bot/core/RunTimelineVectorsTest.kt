package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.ZoneId

/**
 * A run's timeline (RunTimeline.kt, the PWA's lib/run-timeline.ts) against the vectors' `runTimelines`: each case's
 * span, ticks, bars (fractions of the run, exactly) and events with their clock times in the vectors' zone, and
 * `spans`, the lengths in words.
 */
class RunTimelineVectorsTest {
    private val v = Fixture.vectors["runTimelines"]!!

    @Test fun spansMatchVectors() {
        val spans = v["spans"].list
        assertEquals(8, spans.size)
        for (s in spans) assertEquals(s["ms"].long.toString(), s["words"].string, RunTimeline.spanWords(s["ms"].double!!))
    }

    @Test fun timelinesMatchVectors() {
        val team = v["team"]!!
        val tasks = TeamTask.all(team)
        val agents = team["agents"].list.map(Agent::of)
        val zone = ZoneId.of(v["zone"].string!!)
        val cases = v["cases"].list
        assertEquals(4, cases.size)
        for (c in cases) {
            val ids = c["ids"].list.map { it.string!! }
            val want = c["timeline"]!!
            val got = RunTimeline.of(ids, tasks, agents, c["now"].long!!, zone)
            val at = ids.toString()
            assertEquals(at, want["from"].long, got.from)
            assertEquals(at, want["to"].long, got.to)
            assertEquals(at, want["span"].string, got.span)
            assertEquals(at, want["ticks"].list.map { it["x"].double!! to it["label"].string!! }, got.ticks.map { it.x to it.label })
            val bars = want["bars"].list
            assertEquals(at, bars.size, got.bars.size)
            for ((w, g) in bars.zip(got.bars)) {
                assertEquals(at, w["id"].string, g.id)
                assertEquals(at, w["assignee"].string, g.assignee)
                assertEquals(at, w["name"].string, g.name)
                assertEquals(at, w["x0"].double!!, g.x0, 0.0)
                assertEquals(at, w["x1"].double!!, g.x1, 0.0)
                assertEquals(at, w["label"].string, g.label)
                assertEquals(at, w["tone"].string, g.tone.wire)
            }
            val events = want["events"].list.map { listOf(it["at"].long.toString(), it["time"].string, it["who"].string, it["text"].string, it["tone"].string) }
            assertEquals(at, events, got.events.map { listOf(it.at.toString(), it.time, it.who, it.text, it.tone.wire) })
        }
    }
}
