package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.core.AppAsk
import sh.invincible.bot.core.Before
import sh.invincible.bot.core.Fixture
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.RosterRow
import sh.invincible.bot.core.Snapshot
import sh.invincible.bot.core.TeamTask
import sh.invincible.bot.core.fields
import sh.invincible.bot.core.get
import sh.invincible.bot.core.list
import sh.invincible.bot.core.long
import sh.invincible.bot.core.string

/**
 * A connected app's ask as it is drawn, measured: its label first and whole on every row that has it, at every width and text
 * size, beside no agent's mark; and the whole of what it asks on screen, over its answers, before a yes to it can be given.
 */
class AppAskLayoutTest {
    private val v = Fixture.vectors["appAsks"]!!
    private val names = v["names"]!!.fields.mapValues { it.value.string!! }
    private val nameOf = { id: String -> names[id] ?: id }
    private val grant = "ag_" + "A".repeat(22)

    /** The vectors' rows, and the same of an app whose name is as long as one can be shown. */
    private val rows: List<RosterRow> = Roster.rows(Snapshot.of(v["roster"]["snapshot"]!!), emptyList(), Fixture.vectors["agents"]["now"].long!!).filter { it.app != null }.let { of ->
        Fixture.some(of)
        val long = "${AppAsk.MARK} ${AppAsk.name("Acme Corporation ".repeat(9))}"
        of + of.map { it.copy(line = it.line.replace(it.app!!, long), plain = it.plain.replace(it.app, long), app = long) }
    }

    private val sizes = listOf(280, 360, 411, 600).flatMap { w -> listOf(1f, 1.3f, 1.5f, 2f).map { w to it } }

    private fun shown(width: Int, fontScale: Float, content: @Composable () -> Unit) = LayoutProbe(width, fontScale) { Column(Modifier.width(width.dp)) { content() } }

    /** The label and what is asked, in a row: the label whole, and what it asks under it. */
    private fun held(at: String, row: RosterRow, line: String, width: Int, probe: LayoutProbe) {
        assertEquals("$at: over one another", emptyList<String>(), probe.overlaps)
        val label = probe.words.single { it.words == row.app }
        assertFalse("$at: $label is cut", label.cut)
        val rest = probe.words.single { it.words == line.removePrefix(row.app!!).trim() }
        assertTrue("$at: $rest is under $label", rest.at.top >= label.at.bottom)
        for (w in probe.words) assertTrue("$at: $w is past the edge", w.at.left >= 0 && w.at.right <= width)
    }

    @Test fun aRowsLabelIsFirstAndNeverCut() {
        for ((width, fontScale) in sizes) for (row in rows) {
            val at = "${row.id}, $width dp, text $fontScale"
            held("the list, $at", row, row.plain, width, shown(width, fontScale) { HomeRowView(row.name, row.plain, "10:40 PM", "Needs you", false, face = { Spacer(Modifier.size(44.dp)) }, state = row.state, app = row.app) {} })
            held("its seat among the agents, $at", row, row.line, width, shown(width, fontScale) { RoomSeat(row) {} })
            // (An agent's seat draws its mark, which needs a screen: its line alone, in what is left beside it.)
            held("its seat's line, $at", row, row.line, width - 120, shown(width - 120, fontScale) { RowLine(row.line, row.app, Type.body, Color.Black, maxLines = 2) })
            held("found, $at", row, row.plain, width, shown(width, fontScale) { FoundRow(Found("k", { Spacer(Modifier.size(28.dp)) }, row.name, row.plain, row.app) {}) })
        }
    }

    /** A row that is nobody's app's is drawn as it was: one line of words, cut where it is too long. */
    @Test fun aRowOfNobodysAppIsAsItWas() {
        val words = shown(360, 1f) { HomeRowView("Ada", "Working on “Restore the last workspace”, and then some more", null, null, false, face = { Spacer(Modifier.size(44.dp)) }) {} }.words.map { it.words to it.at.height }
        assertEquals(listOf("Ada" to 20, "Working on “Restore the last workspace”, and then some more" to 20), words.filter { !it.first.isNullOrBlank() })
    }

    private val task = TeamTask.of(v["tasks"].list.first()["task"]!!)
    private val ask = AppAsk.of(task, nameOf)!!

    /** In Needs you and in a chat its line is whole, beside no agent's mark, its answer beside it and no yes. */
    @Test fun itsLineIsWholeWhereItIsAnswered() {
        for ((width, fontScale) in sizes) for (line in listOf(ask.line, "${rows.last().app} asks to use GitHub")) {
            val decision = Decision("t:1", Lead.App, line, "Tidy", answer = Answer(AppAsk.yesLabel(task, "approve")) {}, rest = emptyList(), open = {})
            for ((where, probe) in listOf("Needs you" to shown(width, fontScale) { DecisionRow(decision, false) }, "a chat" to shown(width, fontScale) { AskWords(decision) })) {
                val at = "$where, $width dp, text $fontScale"
                assertEquals("$at: over one another", emptyList<String>(), probe.overlaps)
                assertEquals("$at: cut", emptyList<String>(), probe.cut)
                assertEquals("$at: broken", emptyList<String>(), probe.broken.filter { "Review…" in it || "Connected" in it })
                assertTrue("$at: ${probe.words}", probe.words.any { it.words == line })
            }
        }
        // (Any other's who is a line, as it was.)
        val other = Decision("t:1", Lead.Icon(ShieldIcon), ask.line.repeat(3), "Tidy", answer = null, rest = emptyList(), open = {})
        assertEquals(1, shown(360, 1f) { DecisionRow(other, false) }.cut.size)
    }

    private fun whole(goal: String = "Tidy the notes of the importer.\n\n" + "Say what changed, and why. ".repeat(60), gates: List<String> = listOf("bun test packages/ledger --only-failures", "bun run check"), yes: String = "approve") =
        AppAsk.whole(task.copy(title = "Tidy the notes of the importer before the release", goal = goal, gates = gates), yes, nameOf)!!

    /** The whole of it is on the sheet, in this order, none of it cut, and what answers it is under all of it. */
    @Test fun theWholeOfItIsOverItsAnswers() {
        for ((width, fontScale) in sizes) for (yes in listOf("approve", "resume", "again")) {
            val w = whole(yes = yes)
            val at = "$yes, $width dp, text $fontScale"
            val probe = shown(width, fontScale) { WholeAsk(w, "Your node didn't answer.", false, {}, {}) }
            assertEquals("$at: cut", emptyList<String>(), probe.cut)
            assertEquals("$at: over one another", emptyList<String>(), probe.overlaps)
            val words = probe.words.sortedBy { it.at.top }.map { it.words }
            val said = listOf(w.ask.line, w.note, w.title, w.goal, "Done when these pass:") + w.gates + listOf(w.budget, "Your node didn't answer.")
            assertEquals(at, said, words.filter { it in said })
            assertEquals("$at: its answers, and nothing under them", setOf(w.no, w.yes), words.drop(said.size).toSet())
            val end = probe.words.filter { it.words in said }.maxOf { it.at.bottom }
            for (answer in listOf(w.no, w.yes)) assertTrue("$at: $answer", probe.words.single { it.words == answer }.at.top >= end)
            for (p in probe.words) assertTrue("$at: $p is past the edge", p.at.left >= 0 && p.at.right <= width)
        }
    }

    /** Its brief not kept on the phone, or nothing of its goal to read: no yes to it. */
    @Test fun thereIsNoYesToWhatIsntShown() {
        for (yes in listOf("approve", "resume", "again")) {
            val w = whole(goal = "", yes = yes)
            val words = shown(360, 1f) { WholeAsk(w, null, false, {}, {}) }.words.map { it.words!! }
            assertTrue("$words", w.no in words && w.yes !in words && words.any { it.startsWith("Its brief isn't kept on this ") })
        }
    }

    private val args = Json.obj("repository" to "example/notes", "title" to "A title ".repeat(30).trim(), "labels" to listOf("bug", "later"), "body" to Json.obj("text" to "One.\nTwo.", "draft" to false))
    private fun action(vararg more: Pair<String, Any?>) = Json.obj("id" to "a_1", "by" to "arm:app.$grant", "connector" to "github", "tool" to "issues.create", "class" to "outward", "target" to "POST /repos/example/notes/issues", "args" to args, "expires" to System.currentTimeMillis() + 3_600_000, "app" to Json.obj("id" to grant, "name" to "Claude"), *more)

    private fun card(a: Json, width: Int = 360, fontScale: Float = 1f) = shown(width, fontScale) { Approval(a, "Invincible", AppAsk.of(a, "GitHub")) {} }

    /** An app's call: the app first, every argument of it on the card without a tap, and its answers under all of it. */
    @Test fun anAppsCallIsWholeOverItsAnswers() {
        for ((width, fontScale) in sizes) {
            val at = "$width dp, text $fontScale"
            val probe = card(action("why" to "It's nine.", "before" to "The same call is being sent now (a_${"A".repeat(22)}): see what comes of it before you approve this one."), width, fontScale)
            assertEquals("$at: cut", emptyList<String>(), probe.cut)
            assertEquals("$at: over one another", emptyList<String>(), probe.overlaps)
            val words = probe.words.sortedBy { it.at.top }.map { it.words!! }
            assertEquals(at, listOf("Connected app “Claude” asks to use GitHub", "From an app you connected, not your agent. It reaches GitHub only if you approve it."), words.take(2))
            val request = probe.words.single { it.words!!.startsWith("{") }
            for (said in listOf("repository", "example/notes", "A title A title", "labels", "bug", "later", "body", "One.", "Two.", "draft", "false")) assertTrue("$at: $said", said in request.words!!)
            assertEquals("$at: there is nothing to open", emptyList<String>(), words.filter { it.startsWith("Read") || it.startsWith("Hide") })
            assertEquals("$at: its answers last", setOf("Decline", "Approve"), words.takeLast(2).toSet())
            for (answer in listOf("Decline", "Approve")) assertTrue("$at: $answer", probe.words.single { it.words == answer }.at.top >= request.at.bottom)
        }
    }

    /** What Invincible says of a call like it is over why they say they ask, and neither is in the other. */
    @Test fun whatInvincibleSaysIsOverWhyTheyAsk() {
        val cases = Fixture.vectors["actionBefore"]["cases"].list
        Fixture.some(cases)
        for (c in cases) {
            val app = c["action"]["app"] is Json.Obj
            val a = Json.Obj(action().fields.filterKeys { app || it != "app" } + c["action"]!!.fields.filterValues { it != Json.Null } + (if (app) emptyMap() else mapOf("by" to Json.Str("primary"))))
            val words = card(a).words.sortedBy { it.at.top }.map { it.words!! }
            val why = c["why"].string?.let { if (app) "“Claude” says: $it" else "Why: $it" }
            assertEquals("$c", listOfNotNull(c["line"].string, why), words.filter { it == c["line"].string || it.startsWith("“Claude” says: ") || it.startsWith("Why: ") })
            // (In its task's thread too.)
            val item = shown(360, 1f) { AskItem(a, null, "Ada", {}, {}) }.words.map { it.words!! }
            assertEquals("$c", c["line"].string != null, item.contains(Before.line(a) ?: "nothing"))
        }
        assertTrue("with it and without, an app's and not", cases.any { it["line"].string == null } && cases.map { it["action"]["app"] is Json.Obj }.toSet().size == 2)
    }

    /** Anyone else's approval is as it was: who asks, the request a tap away. */
    @Test fun nobodysAppsApprovalIsAsItWas() {
        val words = card(Json.Obj(action("why" to "It's nine.").fields - "app" + ("by" to Json.Str("primary")))).words.sortedBy { it.at.top }.map { it.words!! }
        assertEquals(listOf("Invincible asks", "github.issues.create"), words.take(2))
        assertTrue("$words", "Read the request" in words && words.none { it.startsWith("{") } && "Why: It's nine." in words)
    }

    /** In a thread an app's is reviewed, never allowed there. */
    @Test fun anAppsAskInAThreadIsReviewed() {
        val words = shown(360, 1f) { AskItem(action(), null, "Ada", {}, {}) }.words.map { it.words!! }
        assertEquals("Connected app “Claude” asks to use github", words.first())
        assertTrue("$words", "Review…" in words && "Allow once" !in words && "From an app you connected, not your agent. It reaches github only if you approve it." in words)
        assertTrue("Allow once" in shown(360, 1f) { AskItem(Json.Obj(action().fields - "app" + ("by" to Json.Str("arm:team.primary.ada"))), null, "Ada", {}, {}) }.words.map { it.words!! })
    }

    @Test fun whoAskedIsNeverYourAgentWhereAnAppDid() {
        val asker = askerIn(sh.invincible.bot.app.Table())
        assertEquals("A connected app", asker("arm:app.$grant"))
        for (by in listOf("primary", "arm:claude-code", "n_x")) assertEquals(sh.invincible.bot.core.Primary.name, asker(by))
        assertEquals("The loop mail", asker("loop:mail"))
    }

    // ---- what can't be drawn on a JVM: held by its source ----

    /** Each list hands its rows the label to keep whole. */
    @Test fun everyListHandsItsRowsTheirLabel() {
        assertTrue("line = row.row.plain,\n                            app = row.row.app,\n" in source("ui/HomeList"))
        assertTrue("RowLine(line, app, Type.body," in source("ui/HomeList"))
        assertTrue("row.unread, app = row.app, role" in source("ui/AgentsScreen") && "RowLine(beside, app, " in source("ui/AgentsScreen") && "RowLine(row.line, row.app, " in source("ui/AgentsScreen"))
        assertEquals(2, Regex("""r\.name, r\.line, apps\[r\.kind to r\.id\]\)""").findAll(source("ui/Search")).count())
        assertTrue("RowLine(it, f.app, " in source("ui/Search"))
    }

    private fun source(name: String) = File("src/main/kotlin/sh/invincible/bot/$name.kt").readText()

    private fun lines(of: String) = File("src/main/kotlin").walkTopDown().filter { it.extension == "kt" }.flatMap { file -> file.readLines().filter { of in it }.map { "${file.name}: ${it.trim()}" } }.toList()

    /** Every answer to an approval goes through what says the app back: nothing else posts a yes. */
    @Test fun everyYesToAnApprovalGoesThroughWhatSaysTheAppBack() {
        assertEquals(
            listOf(
                "AppModel.kt: client?.post(\"/api/actions/decide\", AppAsk.decision(action, approve, note))",
                "Notices.kt: client.post(\"/api/actions/decide\", Json.obj(\"id\" to action, \"approve\" to false))",
            ),
            lines("\"/api/actions/decide\"").sorted(),
        )
    }

    /** And every answer to a task. */
    @Test fun everyYesToATaskGoesThroughWhatSaysTheAppBack() {
        val control = lines("\"/api/team/control\"").sorted()
        assertEquals("a task's: $control", 4, control.size)
        assertTrue(control.any { "AppAsk.control(task, action)" in it && it.startsWith("AppModel.kt") })
        assertTrue("stopping one", control.any { "\"action\" to \"stop\"" in it && it.startsWith("AppModel.kt") })
        assertTrue("an agent's own, paused and resumed", control.any { "\"agent\" to id" in it && it.startsWith("AgentScreen.kt") })
        assertTrue("and Needs you's, whose bodies are these", control.any { "body" in it && it.startsWith("Needs.kt") })
        assertEquals(
            listOf(
                "\"Agent paused\" -> Decision(key, Lead.Agent(row), \"\${row.agentName} is paused\", row.title, answer = Answer(\"Resume\") { control(key, Json.obj(\"agent\" to row.agent, \"action\" to \"resume\")) }, rest = emptyList(), open = open, chat = null)",
                "else control(key, task?.let { AppAsk.control(it, action) } ?: Json.obj(\"task\" to row.id, \"action\" to action))",
            ),
            source("ui/Needs").lines().map { it.trim() }.filter { "control(" in it && "fun control" !in it }.sorted(),
        )
        // (Given again, it is TaskWords.giveAgain's, whose `app` the vectors hold.)
        assertEquals(listOf("Steps.kt: \"again\" to task.id,"), lines("\"again\" to "))
        assertEquals("what gives a task again gives that", 2, lines("TaskWords.giveAgain(task)").size)
    }

    /** A yes to an app's approval opens the whole of it wherever it is asked: in a row, and in a thread. */
    @Test fun anApprovalsYesOpensTheWholeOfItFirst() {
        assertTrue("answer = Answer(if (whole) \"Review…\" else \"Allow once\") { if (whole) card(a) else confirming = a }," in source("ui/Needs") && "val whole = AppAsk.wholeFirst(a)" in source("ui/Needs"))
        // (In a thread an app's opens what waits; only another's is allowed there.)
        assertTrue("{ if (ask != null) more() else if (kind == \"delete\") confirming = true else decide(true) }" in source("ui/Needs"))
        assertEquals("what Invincible says of a call like it: before it is allowed in a thread, and before it is sent", 2, source("ui/Needs").split("Before.line(a)").size - 1)
    }

    /** And a yes to a task of one: each place asks the one rule, and no other button is a yes. */
    @Test fun aTasksYesOpensTheWholeOfItFirst() {
        for (name in listOf("ui/Needs", "ui/TaskScreen", "ui/AgentScreen")) {
            val text = source(name)
            assertTrue("$name: a task's yes", Regex("""if \(AppAsk\.wholeFirst\(task, action\)\) reviewing = """).containsMatchIn(text))
            assertTrue("$name: opens the whole of it", Regex("""[Rr]eviewing.*AppAskSheet\(app, (?:it|task), (?:yes|"approve"), close = \{ reviewing = (?:null|false) \}\)""").containsMatchIn(text))
        }
        // (Every button that says yes to a task is named by the rule that says what it does: an agent's Resume alone is none.)
        for ((name, approve, resume) in listOf(Triple("ui/Needs", 1, 1), Triple("ui/TaskScreen", 1, 3), Triple("ui/AgentScreen", 1, 0), Triple("ui/ProofSheet", 1, 2))) {
            val text = source(name)
            fun times(words: String) = text.split(words).size - 1
            assertEquals(name, approve to resume, times("AppAsk.yesLabel(task, \"approve\")") to times("AppAsk.yesLabel(task, \"resume\")"))
            assertEquals(name, emptyList<String>(), text.lines().filter { Regex("""(?:"Approve"|"Resume")\)? ?(?:,|to|\{)""").containsMatchIn(it) && "Agent paused" !in it }.map { it.trim() })
        }
        // (Given again, what an app asked that you never approved opens whole first.)
        assertTrue("if (whole) AppAskSheet(app, task, \"again\"" in source("ui/TaskScreen"))
        assertTrue("AppAsk.againWords(task)?.let" in source("ui/TaskScreen"))
    }

    /** Where an app asks to use a service, its plug stands, and no agent's mark: in a row, in a chat, in a thread. */
    @Test fun noFaceOfAnAgentsIsBesideAnAppsApproval() {
        val needs = source("ui/Needs")
        assertEquals("each place that draws what leads a decision draws an app's plug", 3, Regex("""is Lead\.App -> AppFace\(""").findAll(needs).count())
        assertEquals("an approval's row, and its place in a thread", 2, needs.split("if (ask != null) Lead.App else if (row != null) Lead.Agent(row)").size - 1)
    }

    /** And where it asks for a task: in a row, in a chat, at its thread's head. */
    @Test fun noFaceOfAnAgentsIsBesideAnAppsTask() {
        assertTrue("if (task?.app != null) Lead.App else Lead.Agent(row)" in source("ui/Needs"))
        val chat = source("ui/AgentScreen")
        assertTrue("if (ask != null) AppFace(28.dp) else if (handed != null)" in chat)
        assertTrue("its words there, and that it is an app's", "Text(AppAsk.proposal(task, nameOf) ?: ask.line, style = Type.body)" in chat && "Text(ask.note, " in chat)
        assertTrue("and over its answers in its thread", "if (line != null) AppSays(line, text)" in source("ui/TaskScreen") && "AppAsk.of(task, nameOf)?.line, answer" in source("ui/TaskScreen"))
        assertTrue("if (task.app == null && (task.givenBy == \"primary\" || task.proposedBy == \"primary\")) PrimaryMark(18.dp)" in source("ui/TaskScreen"))
    }
}
