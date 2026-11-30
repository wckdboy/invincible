package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

/** At the largest text sizes, what is in a tablet's sidebar has its words whole. */
class LargeTextTest {
    // "Turn on notifications" was "Turn on", its other word past its one line (a tablet's sidebar at text size 1.75).
    @Test fun anAnswersWordsAreWholeWhereItIsNarrow() {
        // (Its card in the sidebar of a tablet held upright: its margins and its own padding, 16 each side of each.)
        for (fontScale in listOf(1f, 1.3f, 1.75f, 2f)) {
            val probe = LayoutProbe(1000, fontScale) { Box(Modifier.width(sidebarWidth(800.dp, fontScale) - 64.dp)) { AnswerPill("Turn on notifications", {}) } }
            assertEquals("text $fontScale", emptyList<String>(), probe.cut + probe.broken)
        }
    }

    @Test fun theSidebarIsWiderForLargerTextButLeavesThePageItsRoom() {
        assertEquals(280.dp, sidebarWidth(window = 1333.dp, fontScale = 1f))
        assertEquals(280.dp, sidebarWidth(window = 1333.dp, fontScale = 0.85f))
        assertEquals(364.dp, sidebarWidth(window = 1333.dp, fontScale = 1.3f))
        assertEquals(392.dp, sidebarWidth(window = 1333.dp, fontScale = 2f))
        assertEquals(320.dp, sidebarWidth(window = 800.dp, fontScale = 2f))
        assertEquals(280.dp, sidebarWidth(window = 600.dp, fontScale = 2f))
    }
}
