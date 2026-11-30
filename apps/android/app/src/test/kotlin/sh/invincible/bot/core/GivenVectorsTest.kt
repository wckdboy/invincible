package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The tasks a chat gave (lib/given.ts), against the vectors' `given` section: skewMs, turn placement, card rows and
 * head, plus core's `looked` section (hiding the node's raw ended-task note).
 */
class GivenVectorsTest {
    private val g = Fixture.vectors["given"]!!

    private fun rowJson(r: Given.Row): Json {
        val fields = linkedMapOf<String, Json>(
            "id" to Json.of(r.id),
            "assignee" to Json.of(r.assignee),
            "name" to Json.of(r.name),
            "shipped" to Json.of(r.shipped),
            "line" to Json.of(r.line),
            "end" to Json.of(r.end),
            "tone" to Json.of(r.tone.wire),
            "verdict" to Json.of(r.verdict),
        )
        if (r.avatar != null && r.avatar != Json.Null) fields["avatar"] = r.avatar
        return Json.Obj(fields)
    }

    // A chat says a task once (the lead's word, 30 November 2026): its card's row says how it stands and stops it.
    @Test fun whatIsUnderWayLeavesOutWhatACardShows() {
        val cases = g["strip"].list
        assertEquals(3, cases.size)
        for (c in cases) {
            val under = c["under"].list.map { UnderwayTask(it.string!!, "T", "ada", "Ada", "running", "", "r") }
            assertEquals(c["strip"].list.map { it.string }, UnderwayWords.strip(under, c["carded"].list.mapNotNull { it.string }.toSet()).map { it.id })
        }
    }

    @Test fun aRowsTaskIsStoppedFromItsCardWhileItIsInHand() {
        val tasks = g["team"]["tasks"].list.map(TeamTask::of).associateBy { it.id }
        val cases = g["stops"].list
        assertEquals(tasks.size, cases.size)
        for (c in cases) assertEquals(c["status"].string, c["stop"].bool, Given.stops(tasks.getValue(c["id"].string!!), may = true))
        for (task in tasks.values) assertEquals("never by a device that may not", false, Given.stops(task, may = false))
        assertEquals("a task the team doesn't hold yet", false, Given.stops(null, may = true))
    }

    @Test fun skewAndPlacementsMatchVectors() {
        assertEquals(g["skewMs"].long, Given.SKEW_MS)
        val turns = g["turns"].list.map { t ->
            Given.Turn(t["id"].int!!, t["role"].string!!, t["startedAt"].long!!, t["endedAt"].long)
        }
        for (p in g["placements"].list) {
            val given = Given.parseList(p["given"])
            val got = Given.toTurns(turns, given)
            val gotJson = Json.Arr(got.entries.map { (k, v) -> Json.Arr(listOf(Json.of(k), Json.Arr(v.map(Json::of)))) })
            assertEquals(p["placed"]!!.canonical(), gotJson.canonical())
        }
    }

    @Test fun rowsAndHeadMatchVectors() {
        val team = g["team"]!!
        val tasks = TeamTask.all(team)
        val agents = team["agents"].list.map(Agent::of)
        val removed = team["removed"].list.map { (it["id"].string ?: "") to (it["name"].string ?: "") }
        for (c in g["rows"].list) {
            val ids = c["ids"].list.map { it.string!! }
            val rows = Given.rows(ids, tasks, agents, removed)
            assertEquals(ids.toString(), c["rows"]!!.canonical(), Json.Arr(rows.map(::rowJson)).canonical())
            assertEquals(ids.toString(), c["head"].string, Given.head(rows.map { it.tone }))
        }
    }

    @Test fun lookedHidesRawEndedTaskNote() {
        val cases = Fixture.vectors["looked"]!!.list
        assertEquals(4, cases.size)
        for (c in cases) {
            val look = c["look"]!!
            val note = LookNote(look["set"].long ?: 0L, look["note"].string!!)
            val got = UnderwayWords.lookedLine(note, c["when"].string!!)
            assertEquals(c["line"].string, got)
        }
    }
}
