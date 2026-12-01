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
import sh.invincible.bot.core.Fixture
import sh.invincible.bot.core.Roster
import sh.invincible.bot.core.RosterRow
import sh.invincible.bot.core.Snapshot
import sh.invincible.bot.core.get
import sh.invincible.bot.core.long

/**
 * A connected app's ask as it is drawn, measured: its label first and whole on every row that has it, at every width and text
 * size.
 */
class AppAskLayoutTest {
    private val v = Fixture.vectors["appAsks"]!!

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
}
