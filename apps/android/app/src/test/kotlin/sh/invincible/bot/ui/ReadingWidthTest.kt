package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.app.Bubble

/** A chat and a thread are no wider than words are read well at (760 dp, the web's thread), in the middle of a tablet's pane. */
class ReadingWidthTest {
    @Test fun aColumnOfWordsIsNoWiderThanItIsReadAndInTheMiddleOfWhatIsWider() {
        fun at(width: Int) = LayoutProbe(width) { Box(Modifier.reading()) { Text("a") } }.parts.first().at
        assertEquals(0 to 411, at(411).let { it.left to it.width })
        assertEquals(0 to 760, at(760).let { it.left to it.width })
        assertEquals(145 to 760, at(1050).let { it.left to it.width })
    }

    @Test fun aThreadsPartIsInTheMiddleAndWhatItHoldsUnderOneAnother() {
        val probe = LayoutProbe(1018) { ThreadPart { Text("word ".repeat(400).trim()); Text("under it") } }
        assertEquals(emptyList<String>(), probe.overlaps)
        assertEquals(145 to 728, probe.parts.first().at.let { it.left to it.width })
    }

    @Test fun aChatsItemIsInTheMiddleOfATabletsPaneAndAsWideAsAPhone() {
        val long = Bubble(role = "assistant", text = "word ".repeat(400).trim())
        for ((pane, from, to) in listOf(Triple(1050, 145, 905), Triple(411, 0, 411))) {
            for (b in listOf(long, Bubble(role = "user", text = "Hi"))) {
                val words = LayoutProbe(pane) { ChatItemFrame("chat.message") { ChatMessage(b, time = "09:00") } }.words
                assertTrue("at $pane: ${words.map { it.at }}", words.all { it.at.left >= from && it.at.right <= to })
            }
            val yours = LayoutProbe(pane) { ChatItemFrame("chat.message") { ChatMessage(Bubble(role = "user", text = "Hi"), time = null) } }.words.single()
            assertEquals("yours at the end of the column", to - 16 - 12, yours.at.right)
        }
    }
}
