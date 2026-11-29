package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The list's search finds as the iPhone's does (Home.filter, then Chats.filter: HomeTests'
 * searchFindsRowsByTheirNameOrLineYourAgentAmongThem, its rows here) and as the PWA's lib/find.ts: nothing before a word
 * is typed; then the rows whose name and line hold every word, the agents first and then the rooms; then the chats; then
 * the pages, only where the words are in their names.
 */
class FindTest {
    private val primary = Find.Row("primary", Primary.HANDLE, "Invincible", "Working on: Make sync resume")
    private val builder = Find.Row("agent", "builder", "Builder", "Sync survives a dropped connection")
    private val release = Find.Row("room", "room-1", "Release", "Ops · Ship 0.4")
    private val pages = listOf(Find.Page("p:inbox", "Needs you", aka = "inbox"), Find.Page("p:loops", "Loops", aka = "schedule cron"), Find.Page("p:settings", "Settings"))
    private fun chat(id: String, title: String, project: String? = null): Json = Json.obj("id" to id, "title" to title, "project" to project)

    private fun ids(found: Find.Found) = listOf(
        found.agents.map { it.id },
        found.rooms.map { it.id },
        found.chats.map { it["id"].string },
        found.pages.map { it.key },
    )

    private fun find(query: String, rows: List<Find.Row> = listOf(primary, builder, release), chats: List<Json> = emptyList()) = Find.of(query, rows, chats, pages)

    @Test fun nothingBeforeAWordIsTyped() {
        for (query in listOf("", "   ")) {
            val found = find(query, chats = listOf(chat("a", "Release checklist")))
            assertTrue(query, found.none)
            assertEquals(listOf(emptyList<String>(), emptyList(), emptyList(), emptyList()), ids(found))
        }
    }

    @Test fun aRowByItsNameOrItsLineEveryWordInEitherInAnyCaseYourAgentAmongThem() {
        assertEquals(listOf(Primary.HANDLE, "builder"), find("sync").agents.map { it.id })
        assertEquals(listOf("builder"), find("dropped").agents.map { it.id })
        assertEquals(listOf("room-1"), find("RELEASE ship").rooms.map { it.id })
        assertEquals(listOf(Primary.HANDLE), find("invincible").agents.map { it.id })
        assertTrue(find("nothing like it").none)
    }

    @Test fun theAgentsFirstThenTheRoomsEachInTheListsOrder() {
        val forge = Find.Row("room", "forge", "Forge", "Builder is working on sync")
        val found = find("builder", rows = listOf(forge, builder, release))
        assertEquals(listOf("builder"), found.agents.map { it.id })
        assertEquals(listOf("forge"), found.rooms.map { it.id })
        assertEquals(listOf(Primary.HANDLE, "builder"), find("sync", rows = listOf(forge, primary, builder)).agents.map { it.id })
    }

    @Test fun thenTheChatsByTheirTitlesAndProjects() {
        val chats = listOf(chat("a", "Release checklist"), chat("b", "Lunch"), chat("c", "Notes", project = "release"))
        assertEquals(listOf("a", "c"), find("release", rows = listOf(primary), chats = chats).chats.map { it["id"].string })
        assertEquals(listOf("a"), find("release checklist", rows = listOf(primary), chats = chats).chats.map { it["id"].string })
    }

    @Test fun thenAPageOnlyWhereTheWordsAreInItsNameOrWhatItAlsoGoesBy() {
        assertEquals(listOf("p:inbox"), find("needs").pages.map { it.key })
        assertEquals(listOf("p:inbox"), find("inbox").pages.map { it.key })
        assertEquals(listOf("p:loops"), find("loops cron").pages.map { it.key })
        // (A word in no page's name finds none: no near-miss, and no list of every page.)
        assertEquals(emptyList<String>(), find("lps").pages.map { it.key })
        assertEquals(emptyList<String>(), find("sync").pages.map { it.key })
    }
}
