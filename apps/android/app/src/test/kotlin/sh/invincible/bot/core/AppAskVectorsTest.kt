package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A connected app's ask (core's app-ask.ts, the web's lib/app-asks.ts), held to the vectors' `appAsks`: the app first and
 * marked, by its name in quotes it can't close, never as your agent's or an agent's of yours; what your yes says back; and
 * where a yes opens the whole of it first.
 */
class AppAskVectorsTest {
    private val v = Fixture.vectors["appAsks"]!!
    private val names = v["names"]!!.fields.mapValues { it.value.string!! }
    private val nameOf = { id: String -> names[id] ?: id }

    private fun said(ask: AppAsk.Said?): Json = if (ask == null) Json.Null else Json.obj("app" to ask.app, "mark" to ask.mark, "line" to ask.line, "note" to ask.note, "echo" to ask.echo)

    @Test fun eachAskIsSaidInCoresWords() {
        assertEquals(v["mark"].string, AppAsk.MARK)
        val cases = v["cases"].list
        Fixture.some(cases)
        for (c in cases) {
            val of = c["of"]
            val app = AskingApp.of(c["app"])!!
            val got = when (of["kind"].string) {
                "task" -> AppAsk.task(app, of["agent"].string!!, of["passedOn"].string)
                "call" -> AppAsk.call(app, of["service"].string!!)
                else -> error("a kind of ask nobody here knows: $of")
            }
            assertEquals(c["ask"]!!.canonical(), said(got).canonical())
            assertTrue("its label first, then what it asks: ${got.line}", got.line.startsWith("${got.label} ") && got.label == "${v["mark"].string} ${got.app}")
        }
    }

    /** No quote a name holds, in any script's form, closes the ones it is put in. */
    @Test fun aNameNeverClosesItsQuotes() {
        val quotes = v["quotes"].list
        Fixture.some(quotes)
        for (q in quotes) assertEquals(q["shown"].string, AppAsk.name(q["name"].string!!))
    }

    @Test fun aTaskOfAnAppsIsSaidAndAnsweredAsTheWebHasIt() {
        val tasks = v["tasks"].list
        Fixture.some(tasks)
        for (c in tasks) {
            val task = TeamTask.of(c["task"]!!)
            val at = task.id
            assertEquals(at, (c["ask"] ?: Json.Null).canonical(), said(AppAsk.of(task, nameOf)).canonical())
            assertEquals(at, c["asked"].string, AppAsk.asked(task))
            assertEquals(at, c["echo"]["app"].string, AppAsk.echo(task))
            for (yes in listOf("approve", "resume")) {
                assertEquals("$at, $yes", c["whole"][yes].bool, AppAsk.wholeFirst(task, yes))
                assertEquals("$at, $yes", c["yes"][yes].string, AppAsk.yesLabel(task, yes))
            }
            assertEquals(at, c["again"].string, AppAsk.againWords(task))
            assertEquals(at, c["giveAgain"]!!.canonical(), TaskWords.giveAgain(task).canonical())
        }
        assertTrue("an app's among them, and one that is nobody's app's", tasks.any { it["ask"] is Json.Obj } && tasks.any { it["ask"] == Json.Null })
    }

    /** Over its thread and its answers the app's words come before anyone's: a node's, an agent's, your agent's. */
    @Test fun itsThreadSaysTheAppBeforeAnyone() {
        for (c in v["tasks"].list) {
            val task = TeamTask.of(c["task"]!!)
            val ask = c["ask"]
            if (ask !is Json.Obj) continue
            for (node in listOf(null, "laptop")) for (proposer in listOf(null, "Ada", "Invincible")) {
                val head = TaskWords.dispatch(task, nameOf(task.assignee), node, proposer, nameOf)
                val want = if (task.status == "proposed") c["card"]["proposed"].string else c["asked"].string + if (c["task"]["app"]["approved"].long != null) ", and you approved it" else ""
                assertEquals(task.id, want, head)
                assertEquals(task.id, ask["note"].string, TaskWords.ask(task, nameOf(task.assignee), node, proposer, nameOf))
                assertEquals(task.id, ask["line"].string, TaskWords.asker(task, nameOf(task.assignee), node, nameOf))
                assertEquals(task.id, "${ask["line"].string}: “${task.title}”", AppAsk.proposal(task, nameOf))
            }
        }
        // (Handed over by another node, and an app's: the app's all the same.)
        val handed = TeamTask.of(Json.Obj(v["tasks"].list.first()["task"]!!.fields + ("givenBy" to Json.Str("node:n_${"b".repeat(43)}")) + ("proposedBy" to Json.Str("node:n_${"b".repeat(43)}"))))
        for (words in listOf(TaskWords.dispatch(handed, "Ada", "laptop", null, nameOf), TaskWords.asker(handed, "Ada", "laptop", nameOf))) assertTrue(words, words.startsWith("Connected app “Claude” asks Ada for a task"))
        val none = v["tasks"].list.map { TeamTask.of(it["task"]!!) }.single { it.app == null }
        assertNull("nobody's app's is given again on no budget, as ever", TaskWords.giveAgain(none.copy(budgetUsd = 2.0))["budgetUsd"])
        assertEquals("Ada proposes it: it starts when you approve it", TaskWords.dispatch(none, "Ada", null, "Ada", nameOf))
        assertNull(AppAsk.proposal(none, nameOf))
    }

    @Test fun theListsRowsSayTheAppFirst() {
        val roster = v["roster"]
        val want = roster["rows"].list
        Fixture.some(want)
        val rows = Roster.rows(Snapshot.of(roster["snapshot"]!!), emptyList(), Fixture.vectors["agents"]["now"].long!!)
        for (w in want) {
            val row = rows.single { it.id == w["id"].string }
            assertEquals(w.canonical(), Json.obj("id" to row.id, "kind" to row.kind, "line" to row.line, "plain" to row.plain, "needs" to row.needs).canonical())
            assertEquals("its label, which a row never cuts", "Connected app “Claude”", row.app)
            assertTrue(row.plain.startsWith("${row.app} "))
        }
        assertTrue("and no other row has one", rows.filter { r -> want.none { it["id"].string == r.id } }.all { it.app == null })
    }

    @Test fun theWorkSaysWhoseItIs() {
        val want = v["work"]["rows"].list
        Fixture.some(want)
        val snapshot = v["roster"]["snapshot"]!!
        val rows = Work.attended(snapshot["agents"].list.map(Agent::of), TeamTask.all(snapshot), null, emptyList(), emptyList(), Fixture.vectors["agents"]["now"].long!!).needs
        assertEquals(want.map { it.canonical() }, rows.map { Json.obj("id" to it.id, "word" to it.word, "detail" to it.detail, "title" to it.title).canonical() })
    }

    /** What the phone kept to show before the node answers says whose an ask is, as the node's answer does. */
    @Test fun aRowKeptOnThePhoneSaysTheAppToo() {
        val node = sh.invincible.bot.app.PairedNode(origin = "https://node.example.test", device = "c_x", name = "Phone", fleet = "f_x", nodeName = "homelab", fleetName = "measure", nodeId = "n_x")
        val kept = sh.invincible.bot.app.KeptTable.of(node, v["roster"]["snapshot"]!!, null, emptyList(), 0, 1)
        val team = sh.invincible.bot.app.KeptTable.read(kept, node)!!.team
        assertTrue(team["tasks"].list.all { it["app"]!!.fields.keys == setOf("id", "name") })
        val more = Json.obj("tasks" to listOf(Json.obj("id" to "t", "app" to Json.obj("id" to grant, "name" to "Claude", "approved" to 1, "began" to 2, "host" to "app.example.test"))))
        assertEquals(setOf("id", "name", "approved"), sh.invincible.bot.app.KeptTable.of(node, more, null, emptyList(), 0, 1)["team"]["tasks"].list.single()["app"]!!.fields.keys)
        val rows = Roster.rows(Snapshot.of(team), emptyList(), 1)
        for (w in v["roster"]["rows"].list) assertEquals(w["plain"].string, rows.single { it.id == w["id"].string }.plain)
    }

    /** A yes to an app's work names the app; a no, or a yes to anyone else's, names none. */
    @Test fun aYesToATaskSaysTheAppBackAndNothingElseDoes() {
        for (c in v["tasks"].list) {
            val task = TeamTask.of(c["task"]!!)
            val echo = c["echo"]["app"].string
            for (action in listOf("approve", "resume")) assertEquals(task.id, Json.obj("task" to task.id, "action" to action, "app" to echo).canonical(), AppAsk.control(task, action).canonical())
            assertEquals(task.id, Json.obj("task" to task.id, "action" to "stop").canonical(), AppAsk.control(task, "stop").canonical())
        }
    }

    /** What opens before a yes has all that the app asked for: whom, its title, its goal, its gates, its budget, to the cent. */
    @Test fun theWholeOfItIsWhatIsOpenedBeforeAYes() {
        val task = TeamTask.of(v["tasks"].list.first()["task"]!!).copy(goal = "Tidy the notes.\n\nThen say what changed.", gates = listOf("bun test", "bun run check"), budgetUsd = 0.5)
        val ask = AppAsk.of(task, nameOf)!!
        val approve = AppAsk.whole(task, "approve", nameOf)!!
        assertEquals(AppAsk.Whole(ask, ask.note, task.title, task.goal, task.gates, "It may spend \$0.50 at your prices.", "Approve", "Decline"), approve)
        assertEquals(approve.copy(note = "${ask.note} Resuming it approves it.", yes = "Approve and resume", no = "Cancel"), AppAsk.whole(task.copy(status = "stopped"), "resume", nameOf))
        // (Given again, it is what is sent, which says what came of it last time.)
        val stopped = task.copy(status = "failed", error = "gave up")
        val again = AppAsk.whole(stopped, "again", nameOf)!!
        assertEquals(approve.copy(note = AppAsk.againWords(stopped)!!, goal = TaskWords.giveAgain(stopped)["goal"].string, yes = "Give it again", no = "Cancel"), again)
        assertTrue(again.goal!!, again.goal.startsWith(task.goal) && again.goal != task.goal)
        for ((usd, words) in listOf(0.5 to "\$0.50", 2.0 to "\$2.00", 12.0 to "\$12.00", 0.004 to "\$0.004", 12.345 to "\$12.345", 1e-7 to "\$0.0000001")) assertEquals("It may spend $words at your prices.", AppAsk.whole(task.copy(budgetUsd = usd), "approve", nameOf)!!.budget)
        assertNull("no budget, none said", AppAsk.whole(task.copy(budgetUsd = null), "approve", nameOf)!!.budget)
        assertNull("its brief isn't kept on the phone: there is nothing to say yes to", AppAsk.whole(task.copy(goal = ""), "approve", nameOf)!!.goal)
        assertNull("nor again, whatever would be sent", AppAsk.whole(stopped.copy(goal = " "), "again", nameOf)!!.goal)
    }

    /** It opens for what an app asks that you never approved, and for nothing else. */
    @Test fun theWholeOfItOpensForEveryYesThatTheWebOpensItFor() {
        for (c in v["tasks"].list) {
            val task = TeamTask.of(c["task"]!!)
            for (yes in listOf("approve", "resume")) assertEquals("${task.id}, $yes", c["whole"][yes].bool, AppAsk.whole(task, yes, nameOf) != null)
            assertEquals(task.id, task.app != null && task.app?.approved == null, AppAsk.whole(task, "again", nameOf) != null)
            assertNull(task.id, AppAsk.whole(task, "stop", nameOf))
        }
    }

    // ---- an approval ----

    private val grant = "ag_" + "A".repeat(22)

    @Test fun anApprovalAnAppAskedForIsTheApps() {
        val a = Json.obj("id" to "a_1", "by" to "arm:app.$grant", "connector" to "github", "tool" to "issues.create", "app" to Json.obj("id" to grant, "name" to "Claude"))
        val ask = AppAsk.of(a, "GitHub")!!
        assertEquals("Connected app “Claude” asks to use GitHub", ask.line)
        assertEquals(grant, ask.echo)
        assertNull("your agent's own is nobody's app's", AppAsk.of(Json.obj("by" to "primary"), "GitHub"))
        assertNull(AppAsk.of(Json.obj("by" to "arm:team.primary.ada"), "GitHub"))
        // (Its caller says it is an app's though the node named none: never your agent's, and the grant is said back.)
        val unnamed = AppAsk.of(Json.obj("by" to "arm:app.$grant"), "GitHub")!!
        assertEquals("Connected app “an app” asks to use GitHub" to grant, unnamed.line to unnamed.echo)
    }

    /** A yes to an app's names the app; a no, or a yes to anyone else's, names none. */
    @Test fun aYesToAnApprovalSaysTheAppBackAndNothingElseDoes() {
        for (a in listOf(Json.obj("id" to "a_1", "by" to "arm:app.$grant", "app" to Json.obj("id" to grant, "name" to "Claude")), Json.obj("id" to "a_1", "by" to "arm:app.$grant"))) {
            assertEquals(Json.obj("id" to "a_1", "approve" to true, "app" to grant).canonical(), AppAsk.decision(a, true).canonical())
            assertEquals(Json.obj("id" to "a_1", "approve" to true, "note" to "Go on.", "app" to grant).canonical(), AppAsk.decision(a, true, "Go on.").canonical())
            assertEquals(Json.obj("id" to "a_1", "approve" to false).canonical(), AppAsk.decision(a, false, " ").canonical())
        }
        // (The node refuses a yes that names an app where none asked.)
        for (by in listOf("primary", "arm:team.primary.ada", "arm:claude-code", "loop:mail")) assertEquals(Json.obj("id" to "a_2", "approve" to true).canonical(), AppAsk.decision(Json.obj("id" to "a_2", "by" to by), true).canonical())
    }

    /** It opens whole first, as a delete's does: no row's button alone is a yes to either. */
    @Test fun anAppsApprovalOpensWholeFirst() {
        assertTrue(AppAsk.wholeFirst(Json.obj("by" to "arm:app.$grant", "class" to "outward")))
        assertTrue(AppAsk.wholeFirst(Json.obj("by" to "primary", "class" to "delete")))
        assertFalse(AppAsk.wholeFirst(Json.obj("by" to "primary", "class" to "outward")))
    }

    @Test fun itsReceiptSaysTheAppAsked() {
        val a = Json.obj("id" to "a_1", "by" to "arm:app.$grant", "connector" to "github", "tool" to "issues.create", "state" to "done", "target" to "POST /repos", "app" to Json.obj("id" to grant, "name" to "Claude"), "decidedVia" to "c_1", "receipt" to "201 Created")
        val receipt = Receipts.actionReceipt(a, { null }, { null })!!
        assertEquals("connected app “Claude”", receipt.rows.single { it.label == "Asked by" }.value)
    }

    // ---- what Invincible says over an ask ----

    @Test fun whatInvincibleSaysOfACallLikeItIsItsOwnLineAndWhyIsTheirs() {
        val cases = Fixture.vectors["actionBefore"]["cases"].list
        Fixture.some(cases)
        for (c in cases) {
            assertEquals(c.toString(), c["line"].string, Before.line(c["action"]!!))
            assertEquals(c.toString(), c["why"].string, Before.why(c["action"]!!))
        }
        assertFalse("an app's own words are never taken for Invincible's", cases.any { it["action"]["app"] is Json.Obj && it["why"].string != it["action"]["why"].string })
    }
}
