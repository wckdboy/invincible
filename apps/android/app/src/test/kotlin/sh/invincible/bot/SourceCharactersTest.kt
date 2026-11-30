package sh.invincible.bot

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * No source holds a character nobody sees as itself: a space of no width, one that turns the line's direction round, a space
 * that isn't the space bar's. Each is written by its number, so what a reviewer reads is what is compiled, and an editor that
 * drops one (as some do a byte order mark) changes no rule. What a lock screen may show is decided by these (NotifyPayload).
 */
class SourceCharactersTest {
    @Test fun everyCharacterInTheSourcesIsOneYouSee() {
        val unseen = setOf(Character.FORMAT, Character.SPACE_SEPARATOR, Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR, Character.CONTROL, Character.PRIVATE_USE).map { it.toInt() }
        val files = listOf("src/main/kotlin", "src/test/kotlin").flatMap { File(it).walkTopDown().filter { f -> f.extension == "kt" }.toList() }
        assertTrue("${files.size}", files.size > 100)
        val found = files.flatMap { f ->
            f.readLines().flatMapIndexed { i, line -> line.filter { it != ' ' && it != '\t' && Character.getType(it) in unseen }.map { "${f.name}:${i + 1} U+%04X".format(it.code) } }
        }
        assertEquals(emptyList<String>(), found)
    }
}
