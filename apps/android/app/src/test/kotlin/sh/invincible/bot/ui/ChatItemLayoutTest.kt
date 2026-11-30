package sh.invincible.bot.ui

import androidx.compose.runtime.Composable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import sh.invincible.bot.app.Bubble
import sh.invincible.bot.core.LookNote

/**
 * A chat's item, measured: its parts stand under one another, never one over another. From 30 November 2026, 00:40, each item
 * was drawn in a box, which draws one thing over another: an answer's words were under the card of the tasks it gave, and a
 * message's time under its bubble, in a released build (seen on an emulator that evening).
 */
class ChatItemLayoutTest {
    private val answer = "Two things are under way, and **one waits on you**.\n\n- the release\n- the report\n\n```\nbun run check\n```\n\n| what | where |\n|---|---|\n| the release | main |"

    private fun item(width: Int, fontScale: Float, b: Bubble, time: String? = null, retry: (() -> Unit)? = null, choose: ((String) -> Unit)? = null, given: (@Composable () -> Unit)? = null) =
        LayoutProbe(width, fontScale) { ChatItemFrame("chat.message") { ChatMessage(b, time, choose, retry, given) } }

    private fun everySize(check: (Int, Float) -> Unit) {
        for (width in listOf(320, 411, 760)) for (fontScale in listOf(1f, 1.75f)) check(width, fontScale)
    }

    @Test fun anAnswerItsTimeAndTheCardOfWhatItGaveStandUnderOneAnother() = everySize { width, fontScale ->
        val probe = item(width, fontScale, Bubble(role = "assistant", text = answer), time = "Today 12:00") {
            GivenCard(ids = listOf("task-a", "task-b"), tasks = emptyList(), agents = emptyList(), removed = emptyList(), openTask = {}, stop = { null })
        }
        assertEquals("at $width, text $fontScale", emptyList<String>(), probe.overlaps)
        assertEquals("at $width, text $fontScale: broken", emptyList<String>(), probe.broken)
        // (All of it is there, in order.)
        fun top(words: String) = (probe.words.firstOrNull { words in it.words!! } ?: error("\"$words\" isn't there: ${probe.words}")).at.top
        val order = listOf("Today 12:00", "Two things", "the report", "bun run check", "main", "GAVE 2 TASKS", "Run timeline").map(::top)
        assertEquals("at $width, text $fontScale", order.sorted(), order)
        assertEquals("each on its own", order.size, order.toSet().size)
    }

    @Test fun whatElseAMessageIsStandsUnderItsTime() = everySize { width, fontScale ->
        val messages = listOf(
            Bubble(role = "user", text = "What has my fleet been doing today, and does anything need me?", files = listOf("notes.txt", "plan.md")),
            Bubble(role = "user", text = "", look = LookNote(set = 0, note = "The release is out.")),
            Bubble(role = "assistant", text = "It is", status = "streaming", steps = listOf("reading the release notes")),
            Bubble(role = "assistant", text = "", status = "streaming"),
            Bubble(role = "assistant", text = answer, status = "stopped"),
        )
        for (b in messages) {
            val probe = item(width, fontScale, b, time = "Yesterday 23:59")
            assertEquals("${b.role} ${b.status} at $width, text $fontScale", emptyList<String>(), probe.overlaps)
            assertEquals("${b.role} ${b.status} at $width, text $fontScale: broken", emptyList<String>(), probe.broken)
            assertTrue("${probe.words}", probe.words.size >= 2 && probe.words.minBy { it.at.top }.words == "Yesterday 23:59")
        }
        val lost = item(width, fontScale, Bubble(role = "assistant", text = "", error = "It didn't answer.", lost = true), time = "09:00", retry = {})
        assertEquals("a lost answer at $width, text $fontScale", emptyList<String>(), lost.overlaps)
        assertEquals(listOf("09:00", "It didn't answer.", "Retry"), lost.words.sortedBy { it.at.top }.map { it.words })
    }

    /** What ChatScreen draws each item in is what is measured here. */
    @Test fun theChatDrawsEveryItemInTheFrameMeasuredHere() {
        val chat = java.io.File("src/main/kotlin/sh/invincible/bot/ui/ChatScreen.kt").readText()
        val item = chat.substring(chat.indexOf("items(shown, key"), chat.indexOf("ChatItem.Problem ->"))
        val before = item.substring(0, item.indexOf("when (item) {\n                // "))
        assertEquals("the one thing an item is drawn in", listOf("ChatItemFrame(tag) {"), before.lines().map { it.trim() }.filter { Regex("""^\w+(\(.*\))? \{$""").matches(it) && !it.startsWith("items(") })
        assertTrue("a message", Regex("""is ChatItem\.Message -> \{\s+val i = item\.index\s+val b = bubbles\[i]\s+ChatMessage\(""").containsMatchIn(item))
    }
}
